#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <bcrypt.h>
#include <node_api.h>
#include <array>
#include <cstdint>
#include <cstring>
#include <cwchar>
#include <memory>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace {
constexpr DWORD timeout = 3000;
constexpr DWORD maxImage = 128 * 1024 * 1024;
using Frame = std::array<unsigned char, 64>;
using Id = std::array<unsigned char, 16>;
constexpr napi_type_tag jobTag{0x07df2ea8d16a42c3ULL,0x985ea70aa76aa952ULL};

void require(bool ok) {
    if (!ok) throw std::runtime_error("Windows Job host refused the operation");
}
void check(napi_status status) { require(status == napi_ok); }

struct Handle {
    HANDLE value = nullptr;
    Handle() = default;
    explicit Handle(HANDLE handle) : value(handle) {}
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    Handle(Handle&& other) noexcept : value(other.value) { other.value = nullptr; }
    ~Handle() { reset(); }
    void reset() {
        if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);
        value = nullptr;
    }
};

struct LocalMemory {
    void* value = nullptr;
    ~LocalMemory() { if (value) LocalFree(value); }
};

struct AttributeList {
    std::vector<unsigned char> bytes;
    LPPROC_THREAD_ATTRIBUTE_LIST value = nullptr;
    AttributeList() {
        SIZE_T size = 0;
        InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
        require(size > 0);
        bytes.resize(size);
        auto candidate = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(bytes.data());
        require(InitializeProcThreadAttributeList(candidate, 1, 0, &size) != FALSE);
        value = candidate;
    }
    ~AttributeList() { DeleteProcThreadAttributeList(value); }
};

bool same(const std::wstring& left, const std::wstring& right) {
    return CompareStringOrdinal(left.c_str(), -1, right.c_str(), -1, TRUE) == CSTR_EQUAL;
}

bool adminSid(PSID sid) {
    if (IsWellKnownSid(sid, WinLocalSystemSid) || IsWellKnownSid(sid, WinBuiltinAdministratorsSid)) return true;
    LocalMemory trustedInstaller;
    PSID service = nullptr;
    require(ConvertStringSidToSidW(L"S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464", &service) != FALSE);
    trustedInstaller.value = service;
    return EqualSid(sid, service) != FALSE;
}

void validateAcl(HANDLE object) {
    PSID owner = nullptr;
    PACL dacl = nullptr;
    PSECURITY_DESCRIPTOR sd = nullptr;
    const DWORD error = GetSecurityInfo(object, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                                       &owner, nullptr, &dacl, nullptr, &sd);
    LocalMemory memory{sd};
    require(error == ERROR_SUCCESS && owner && adminSid(owner) && dacl);
    constexpr DWORD mutation = GENERIC_WRITE | GENERIC_ALL | WRITE_DAC | WRITE_OWNER | DELETE |
        FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES | FILE_DELETE_CHILD;
    for (DWORD i = 0; i < dacl->AceCount; ++i) {
        void* raw = nullptr;
        require(GetAce(dacl, i, &raw) != FALSE);
        const auto* header = static_cast<ACE_HEADER*>(raw);
        if (header->AceFlags & INHERIT_ONLY_ACE) continue;
        if (header->AceType == ACCESS_DENIED_ACE_TYPE) continue;
        require(header->AceType == ACCESS_ALLOWED_ACE_TYPE);
        auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
        require(!(ace->Mask & mutation) || adminSid(&ace->SidStart));
    }
}

Handle openPinned(const std::wstring& path, bool directory, bool acl) {
    Handle held(CreateFileW(path.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES | (directory ? 0 : GENERIC_READ),
        FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    BY_HANDLE_FILE_INFORMATION info{};
    require(held.value != INVALID_HANDLE_VALUE && GetFileType(held.value) == FILE_TYPE_DISK &&
        GetFileInformationByHandle(held.value, &info) &&
        (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) ==
            (directory ? FILE_ATTRIBUTE_DIRECTORY : 0u) && (directory || info.nNumberOfLinks == 1));
    wchar_t physical[1024]{};
    const DWORD length = GetFinalPathNameByHandleW(held.value, physical, 1024, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    require(length > 4 && length < 1024 && same(physical, L"\\\\?\\" + path));
    if (acl) validateAcl(held.value);
    return held;
}

std::string hashFile(HANDLE file) {
    LARGE_INTEGER size{};
    require(GetFileSizeEx(file, &size) && size.QuadPart > 0 && size.QuadPart <= maxImage);
    std::vector<unsigned char> bytes(static_cast<size_t>(size.QuadPart));
    DWORD read = 0;
    require(ReadFile(file, bytes.data(), static_cast<DWORD>(bytes.size()), &read, nullptr) && read == bytes.size());
    BCRYPT_ALG_HANDLE algorithm = nullptr;
    require(BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) >= 0);
    std::array<unsigned char, 32> digest{};
    const auto status = BCryptHash(algorithm, nullptr, 0, bytes.data(), read, digest.data(), static_cast<ULONG>(digest.size()));
    BCryptCloseAlgorithmProvider(algorithm, 0);
    require(status >= 0);
    const char* hex = "0123456789abcdef";
    std::string result;
    for (auto byte : digest) { result.push_back(hex[byte >> 4]); result.push_back(hex[byte & 15]); }
    return result;
}

std::vector<Handle> lockImage(const std::wstring& path, const std::string& digest) {
    require(path.size() < MAX_PATH && path.size() > 5 && path[1] == L':' && path[2] == L'\\' &&
        GetDriveTypeW(path.substr(0, 3).c_str()) == DRIVE_FIXED &&
        path.find_first_of(L"/:*?\"<>|", 2) == std::wstring::npos);
    // Keep this native entry point confined to the versioned protected deployment tree.
    // Hard-coding the deployment subtree avoids relying on inherited ProgramFiles.
    const std::wstring prefix = L"\\Program Files\\Codex Bridge\\";
    require(path.size() > prefix.size() + 2 && same(path.substr(2, prefix.size()), prefix));
    const auto last = path.find_last_of(L'\\');
    require(last > prefix.size() + 1 && same(path.substr(last + 1), L"WindowsJobSupervisor.exe"));
    std::vector<Handle> held;
    size_t cursor = 3;
    size_t next = 0;
    while ((next = path.find(L'\\', cursor)) != std::wstring::npos) {
        const auto part = path.substr(cursor, next - cursor);
        require(!part.empty() && part.front() != L' ' && part.back() != L'.' && part.back() != L' ');
        held.push_back(openPinned(path.substr(0, next), true, true));
        cursor = next + 1;
    }
    held.push_back(openPinned(path, false, true));
    require(hashFile(held.back().value) == digest);
    return held;
}

void pipe(Handle& reader, Handle& writer, bool childReads, DWORD bytes = 4096) {
    SECURITY_ATTRIBUTES security{sizeof security, nullptr, TRUE};
    require(CreatePipe(&reader.value, &writer.value, &security, bytes) != FALSE);
    require(SetHandleInformation(childReads ? writer.value : reader.value, HANDLE_FLAG_INHERIT, 0) != FALSE);
}

Id randomId() {
    Id id{};
    require(BCryptGenRandom(nullptr, id.data(), static_cast<ULONG>(id.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) >= 0 &&
        id != Id{});
    return id;
}
DWORD get32(const unsigned char* bytes) {
    DWORD value;
    std::memcpy(&value, bytes, 4);
    return value;
}
void put32(unsigned char* bytes, DWORD value) { std::memcpy(bytes, &value, 4); }

struct Session {
    Handle process, send, receive, in, out, err;
    Id launch{}, job{}, request{};
    DWORD pid = 0, supervisorPid = 0, exitCode = 0;
    ULONGLONG deadline = 0;
    Frame frame{};
    DWORD used = 0;
    bool ready = false, terminal = false, closed = false, confirmed = false, stopped = false, writing = false;
    void fail() {
        send.reset();
        receive.reset();
        if (process.value && WaitForSingleObject(process.value, 0) == WAIT_TIMEOUT)
            TerminateProcess(process.value, ERROR_CANCELLED);
        closed = true;
    }
    ~Session() { if (!confirmed) fail(); }
};

struct SendBytes {
    Handle pipe;
    std::vector<unsigned char> bytes;
    bool done = false;
    ~SendBytes() { if (!bytes.empty()) SecureZeroMemory(bytes.data(),bytes.size()); }
};
DWORD WINAPI sendBytes(void* data) {
    std::unique_ptr<std::shared_ptr<SendBytes>> reference(static_cast<std::shared_ptr<SendBytes>*>(data));
    const auto& send = *reference;
    DWORD written = 0;
    send->done = WriteFile(send->pipe.value, send->bytes.data(), static_cast<DWORD>(send->bytes.size()), &written, nullptr)
        && written == send->bytes.size();
    return 0;
}

bool update(Session& session) {
    if (session.closed) return session.confirmed;
    if (session.deadline && GetTickCount64() >= session.deadline) return false;
    DWORD available = 0;
    if (!PeekNamedPipe(session.receive.value, nullptr, 0, nullptr, &available, nullptr)) {
        const DWORD error = GetLastError();
        if ((error != ERROR_BROKEN_PIPE && error != ERROR_PIPE_NOT_CONNECTED) ||
            !session.terminal || session.used) return false;
        const DWORD state = WaitForSingleObject(session.process.value, 0);
        if (state == WAIT_TIMEOUT) return true;
        DWORD status = 0;
        if (state != WAIT_OBJECT_0 || !GetExitCodeProcess(session.process.value, &status) || status) return false;
        session.confirmed = true;
        session.closed = true;
        session.send.reset();
        session.receive.reset();
        return true;
    }
    if (!available) return true;
    if (session.terminal || (session.ready && available > 64 - session.used)) return false;
    DWORD count = 0;
    const DWORD remaining = 64 - session.used;
    if (!ReadFile(session.receive.value, session.frame.data() + session.used,
                  available < remaining ? available : remaining, &count, nullptr) || !count) return false;
    session.used += count;
    if (session.used != 64) {
        if (!session.deadline) session.deadline = GetTickCount64() + timeout;
        return true;
    }
    session.used = 0;
    const auto& frame = session.frame;
    const DWORD pid = get32(frame.data() + 52);
    if (frame[0] != 1 || frame[2] || frame[3] || !pid || get32(frame.data() + 60) ||
        std::memcmp(frame.data() + 4, session.launch.data(), 16)) return false;
    const Id empty{};
    if (!session.ready) {
        if (frame[1] != 1 || std::memcmp(frame.data() + 36, empty.data(), 16) || get32(frame.data() + 56)) return false;
        std::memcpy(session.job.data(), frame.data() + 20, 16);
        if (session.job == empty) return false;
        session.pid = pid;
        session.ready = true;
        session.deadline = 0;
        return true;
    }
    if (pid != session.pid || std::memcmp(frame.data() + 20, session.job.data(), 16) ||
        std::memcmp(frame.data() + 36, session.request.data(), 16) ||
        frame[1] != (session.request == empty ? 4 : 3)) return false;
    session.exitCode = get32(frame.data() + 56);
    session.stopped = frame[1] == 3;
    session.terminal = true;
    if (!session.deadline) session.deadline = GetTickCount64() + timeout;
    return true;
}

std::wstring wide(napi_env env, napi_value value) {
    size_t size = 0;
    check(napi_get_value_string_utf16(env, value, nullptr, 0, &size));
    require(size && size <= 32766);
    std::vector<char16_t> bytes(size + 1);
    check(napi_get_value_string_utf16(env, value, bytes.data(), bytes.size(), &size));
    std::wstring result(bytes.begin(), bytes.begin() + size);
    require(result.find(L'\0') == std::wstring::npos);
    return result;
}

std::vector<napi_value> arguments(napi_env env, napi_callback_info info, size_t count) {
    std::vector<napi_value> values(count + 1);
    size_t size = values.size();
    check(napi_get_cb_info(env, info, &size, values.data(), nullptr, nullptr));
    require(size == count);
    values.resize(count);
    return values;
}

Session& session(napi_env env, napi_value value) {
    bool tagged = false;
    check(napi_check_object_type_tag(env,value,&jobTag,&tagged));
    require(tagged);
    void* raw = nullptr;
    check(napi_unwrap(env, value, &raw));
    require(raw != nullptr);
    return *static_cast<Session*>(raw);
}

napi_value string(napi_env env, const char* text) {
    napi_value value;
    check(napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &value));
    return value;
}

template<typename Callback> napi_value protect(napi_env env, Callback callback) {
    try { return callback(); }
    catch (...) {
        napi_throw_error(env, "WINDOWS_JOB_HOST_REJECTED", "Windows Job host refused the operation");
        return nullptr;
    }
}

napi_value launch(napi_env env, napi_callback_info info) {
    return protect(env, [&]() {
        const auto args = arguments(env, info, 6);
        const auto image = wide(env,args[0]), digest = wide(env,args[1]);
        const auto application = wide(env,args[2]), command = wide(env,args[3]), cwd = wide(env,args[4]);
        require(digest.size() == 64 && digest.find_first_not_of(L"0123456789abcdef") == std::wstring::npos &&
            application.size() > 3 && application[1] == L':' && application[2] == L'\\');
        void* environment = nullptr;
        size_t size = 0;
        check(napi_get_buffer_info(env,args[5],&environment,&size));
        require(size >= 4 && !(size & 1) && size <= 512 * 1024);
        std::string expectedDigest;
        expectedDigest.reserve(digest.size());
        for (const wchar_t digit : digest) expectedDigest.push_back(static_cast<char>(digit));
        auto locked = lockImage(image, expectedDigest);
        auto s = std::make_unique<Session>();
        s->launch = randomId();
        std::vector<unsigned char> bootstrap(36);
        std::memcpy(bootstrap.data(),"BJS1",4);
        std::memcpy(bootstrap.data()+4,s->launch.data(),16);
        const std::wstring* fields[]{&application,&command,&cwd};
        for (size_t i = 0; i < 3; ++i) {
            const auto* bytes = reinterpret_cast<const unsigned char*>(fields[i]->data());
            const auto count = fields[i]->size() * sizeof(wchar_t);
            put32(bootstrap.data()+20+4*i,static_cast<DWORD>(count));
            bootstrap.insert(bootstrap.end(),bytes,bytes+count);
        }
        require(bootstrap.size()-36+size <= 512 * 1024);
        put32(bootstrap.data()+32,static_cast<DWORD>(size));
        const auto* block = static_cast<const unsigned char*>(environment);
        bootstrap.insert(bootstrap.end(),block,block+size);

        Handle incoming, outgoing, stdinRead, stdoutWrite, stderrWrite;
        pipe(incoming,s->send,true);
        pipe(s->receive,outgoing,false);
        pipe(stdinRead,s->in,true);
        pipe(s->out,stdoutWrite,false);
        pipe(s->err,stderrWrite,false);
        HANDLE childHandles[]{incoming.value,outgoing.value,stdinRead.value,stdoutWrite.value,stderrWrite.value};
        AttributeList attributes;
        require(UpdateProcThreadAttribute(attributes.value,0,PROC_THREAD_ATTRIBUTE_HANDLE_LIST,childHandles,
                                          sizeof childHandles,nullptr,nullptr) != FALSE);
        // OWNER RIGHTS removes the owner's implicit WRITE_DAC. The helper is
        // single threaded. Neither object grants duplication or mutation rights.
        PSECURITY_DESCRIPTOR processDescriptor = nullptr, threadDescriptor = nullptr;
        require(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            L"D:P(D;;WDWO;;;OW)(A;;0x101000;;;WD)",SDDL_REVISION_1,&processDescriptor,nullptr) != FALSE);
        LocalMemory processSd{processDescriptor};
        require(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            L"D:P(D;;WDWO;;;OW)(A;;0x100000;;;WD)",SDDL_REVISION_1,&threadDescriptor,nullptr) != FALSE);
        LocalMemory threadSd{threadDescriptor};
        SECURITY_ATTRIBUTES processSecurity{sizeof processSecurity,processDescriptor,FALSE};
        SECURITY_ATTRIBUTES threadSecurity{sizeof threadSecurity,threadDescriptor,FALSE};
        STARTUPINFOEXW startup{};
        startup.StartupInfo.cb = sizeof startup;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
        startup.StartupInfo.wShowWindow = SW_HIDE;
        startup.StartupInfo.hStdInput = stdinRead.value;
        startup.StartupInfo.hStdOutput = stdoutWrite.value;
        startup.StartupInfo.hStdError = stderrWrite.value;
        startup.lpAttributeList = attributes.value;
        wchar_t commandLine[96]{};
        require(swprintf_s(commandLine,L"WindowsJobSupervisor.exe --bridge-job-v1 %016llx %016llx",
            reinterpret_cast<unsigned long long>(incoming.value),reinterpret_cast<unsigned long long>(outgoing.value)) > 0);
        wchar_t system[MAX_PATH]{}, windows[MAX_PATH]{};
        const UINT ns = GetSystemDirectoryW(system,MAX_PATH), nw = GetWindowsDirectoryW(windows,MAX_PATH);
        require(ns > 0 && ns < MAX_PATH && nw > 0 && nw < MAX_PATH);
        auto cleanEnvironment = std::wstring(L"SystemRoot=") + windows;
        cleanEnvironment.push_back(0);
        cleanEnvironment.push_back(0);
        PROCESS_INFORMATION pi{};
        s->deadline = GetTickCount64()+timeout;
        require(CreateProcessW(image.c_str(),commandLine,&processSecurity,&threadSecurity,TRUE,EXTENDED_STARTUPINFO_PRESENT |
            CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, cleanEnvironment.data(),system,&startup.StartupInfo,&pi) != FALSE);
        s->process.value = pi.hProcess;
        s->supervisorPid = pi.dwProcessId;
        Handle thread(pi.hThread);
        require(!locked.empty());
        incoming.reset(); outgoing.reset(); stdinRead.reset(); stdoutWrite.reset(); stderrWrite.reset();
        auto packet = std::make_shared<SendBytes>();
        packet->bytes = std::move(bootstrap);
        require(DuplicateHandle(GetCurrentProcess(),s->send.value,GetCurrentProcess(),&packet->pipe.value,0,FALSE,
                                DUPLICATE_SAME_ACCESS) != FALSE);
        auto* reference = new std::shared_ptr<SendBytes>(packet);
        Handle writer(CreateThread(nullptr,0,sendBytes,reference,0,nullptr));
        if (!writer.value) { delete reference; require(false); }
        const auto now = GetTickCount64();
        if (WaitForSingleObject(writer.value,now < s->deadline ? static_cast<DWORD>(s->deadline-now) : 0) != WAIT_OBJECT_0) {
            CancelSynchronousIo(writer.value);
            s->fail();
            require(false);
        }
        require(packet->done);
        while (!s->ready) {
            require(update(*s));
            if (!s->ready) Sleep(5);
        }
        napi_value object;
        check(napi_create_object(env,&object));
        check(napi_type_tag_object(env,object,&jobTag));
        check(napi_wrap(env,object,s.get(),[](napi_env,void* data,void*) { delete static_cast<Session*>(data); },nullptr,nullptr));
        s.release();
        return object;
    });
}

napi_value poll(napi_env env, napi_callback_info info) {
    return protect(env, [&]() {
        auto& s = session(env,arguments(env,info,1)[0]);
        if (!update(s)) s.fail();
        napi_value object, code, supervisorPid;
        check(napi_create_object(env,&object));
        check(napi_create_uint32(env,s.supervisorPid,&supervisorPid));
        check(napi_set_named_property(env,object,"supervisorPid",supervisorPid));
        check(napi_set_named_property(env,object,"state",string(env,
            s.confirmed ? (s.stopped ? "stopped" : "drained") : s.closed ? "unconfirmed" : "running")));
        if (s.confirmed) {
            check(napi_create_uint32(env,s.exitCode,&code));
            check(napi_set_named_property(env,object,"exitCode",code));
        }
        return object;
    });
}

napi_value stop(napi_env env, napi_callback_info info) {
    return protect(env, [&]() {
        auto& s = session(env,arguments(env,info,1)[0]);
        if (!update(s)) s.fail();
        if (!s.closed && !s.terminal && s.request == Id{}) {
            s.request = randomId();
            Frame request{};
            request[0] = 1; request[1] = 2;
            std::memcpy(request.data()+4,s.launch.data(),16);
            std::memcpy(request.data()+20,s.job.data(),16);
            std::memcpy(request.data()+36,s.request.data(),16);
            put32(request.data()+52,s.pid);
            s.deadline = GetTickCount64()+timeout;
            DWORD written = 0;
            if (!WriteFile(s.send.value,request.data(),64,&written,nullptr) || written != 64) s.fail();
        }
        napi_value result;
        check(napi_get_undefined(env,&result));
        return result;
    });
}

napi_value readOutput(napi_env env, napi_callback_info info) {
    return protect(env, [&]() {
        const auto args = arguments(env,info,2);
        auto& s = session(env,args[0]);
        uint32_t stream = 0;
        check(napi_get_value_uint32(env,args[1],&stream));
        require(stream == 1 || stream == 2);
        auto& handle = stream == 1 ? s.out : s.err;
        DWORD available = 0, received = 0;
        napi_value result;
        if (!handle.value || !PeekNamedPipe(handle.value,nullptr,0,nullptr,&available,nullptr)) {
            if (handle.value) require(GetLastError() == ERROR_BROKEN_PIPE);
            handle.reset();
            check(napi_get_null(env,&result));
            return result;
        }
        std::vector<unsigned char> bytes(available < 16384 ? available : 16384);
        if (!bytes.empty()) require(ReadFile(handle.value,bytes.data(),static_cast<DWORD>(bytes.size()),&received,nullptr) != FALSE);
        check(napi_create_buffer_copy(env,received,received ? bytes.data() : nullptr,nullptr,&result));
        return result;
    });
}

struct WriteRequest {
    napi_async_work work = nullptr;
    napi_deferred completion = nullptr;
    napi_ref holder = nullptr;
    Session* owner = nullptr;
    std::vector<unsigned char> bytes;
    bool ok = false;
};

napi_value writeInput(napi_env env, napi_callback_info info) {
    return protect(env, [&]() {
        const auto args = arguments(env,info,2);
        auto& s = session(env,args[0]);
        require(s.in.value && !s.writing && !s.closed);
        void* buffer = nullptr;
        size_t length = 0;
        check(napi_get_buffer_info(env,args[1],&buffer,&length));
        require(length && length <= 16384);
        auto request = std::make_unique<WriteRequest>();
        const auto* bytes = static_cast<const unsigned char*>(buffer);
        request->bytes.assign(bytes,bytes+length);
        request->owner = &s;
        napi_value promise;
        check(napi_create_promise(env,&request->completion,&promise));
        check(napi_create_reference(env,args[0],1,&request->holder));
        const auto created = napi_create_async_work(env,nullptr,string(env,"Windows Job stdin"),
            [](napi_env,void* raw) {
                auto& w = *static_cast<WriteRequest*>(raw);
                DWORD sent = 0;
                w.ok = WriteFile(w.owner->in.value,w.bytes.data(),static_cast<DWORD>(w.bytes.size()),&sent,nullptr)
                    && sent == w.bytes.size();
                SecureZeroMemory(w.bytes.data(),w.bytes.size());
            },
            [](napi_env env2,napi_status status,void* raw) {
                std::unique_ptr<WriteRequest> work(static_cast<WriteRequest*>(raw));
                work->owner->writing = false;
                napi_value value;
                if (status == napi_ok && work->ok) {
                    if (napi_get_undefined(env2,&value) == napi_ok) napi_resolve_deferred(env2,work->completion,value);
                } else {
                    napi_value message;
                    if (napi_create_string_utf8(env2,"Windows Job stdin closed",NAPI_AUTO_LENGTH,&message) == napi_ok &&
                        napi_create_error(env2,nullptr,message,&value) == napi_ok)
                        napi_reject_deferred(env2,work->completion,value);
                }
                napi_delete_reference(env2,work->holder);
                napi_delete_async_work(env2,work->work);
            },request.get(),&request->work);
        if (created != napi_ok || napi_queue_async_work(env,request->work) != napi_ok) {
            if (request->work) napi_delete_async_work(env,request->work);
            napi_delete_reference(env,request->holder);
            require(false);
        }
        s.writing = true;
        request.release();
        return promise;
    });
}

napi_value closeInput(napi_env env, napi_callback_info info) {
    return protect(env, [&]() {
        auto& s = session(env,arguments(env,info,1)[0]);
        require(!s.writing);
        s.in.reset();
        napi_value result;
        check(napi_get_undefined(env,&result));
        return result;
    });
}

napi_value abandon(napi_env env, napi_callback_info info) {
    return protect(env, [&]() {
        auto& s = session(env,arguments(env,info,1)[0]);
        if (!s.closed) s.fail();
        napi_value result;
        check(napi_get_undefined(env,&result));
        return result;
    });
}

napi_value initialize(napi_env env, napi_value exports) {
    return protect(env, [&]() {
        const napi_property_descriptor properties[]{
            {"launch",nullptr,launch,nullptr,nullptr,nullptr,napi_default,nullptr},
            {"poll",nullptr,poll,nullptr,nullptr,nullptr,napi_default,nullptr},
            {"stop",nullptr,stop,nullptr,nullptr,nullptr,napi_default,nullptr},
            {"readOutput",nullptr,readOutput,nullptr,nullptr,nullptr,napi_default,nullptr},
            {"writeInput",nullptr,writeInput,nullptr,nullptr,nullptr,napi_default,nullptr},
            {"closeInput",nullptr,closeInput,nullptr,nullptr,nullptr,napi_default,nullptr},
            {"abandon",nullptr,abandon,nullptr,nullptr,nullptr,napi_default,nullptr},
        };
        check(napi_define_properties(env,exports,sizeof properties/sizeof properties[0],properties));
        return exports;
    });
}
}

NAPI_MODULE(windows_job_host, initialize)
