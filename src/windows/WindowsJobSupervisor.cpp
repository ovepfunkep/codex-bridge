#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <bcrypt.h>
#include <array>
#include <cstdint>
#include <cstring>
#include <cwchar>
#include <vector>

namespace {
constexpr DWORD budget = 3000;
constexpr DWORD maxPayload = 512 * 1024;
using Frame = std::array<unsigned char, 64>;
using Id = std::array<unsigned char, 16>;

struct Handle {
    HANDLE value;
    explicit Handle(HANDLE handle = nullptr) : value(handle) {}
    ~Handle() { reset(); }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    void reset() {
        if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);
        value = nullptr;
    }
};

struct Attributes {
    std::vector<unsigned char> bytes;
    LPPROC_THREAD_ATTRIBUTE_LIST list = nullptr;
    bool initialize() {
        SIZE_T size = 0;
        InitializeProcThreadAttributeList(nullptr, 2, 0, &size);
        if (!size) return false;
        bytes.resize(size);
        auto candidate = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(bytes.data());
        if (!InitializeProcThreadAttributeList(candidate, 2, 0, &size)) return false;
        list = candidate;
        return true;
    }
    ~Attributes() { if (list) DeleteProcThreadAttributeList(list); }
};

DWORD get32(const unsigned char* bytes) {
    DWORD value;
    std::memcpy(&value, bytes, sizeof value);
    return value;
}

void put32(Frame& frame, size_t offset, DWORD value) {
    std::memcpy(frame.data() + offset, &value, sizeof value);
}

bool nonzero(const unsigned char* data, size_t count) {
    for (size_t i = 0; i < count; ++i) if (data[i]) return true;
    return false;
}

HANDLE endpoint(const wchar_t* text) {
    if (std::wcslen(text) != 16) return nullptr;
    uintptr_t raw = 0;
    for (size_t i = 0; i < 16; ++i) {
        const wchar_t c = text[i];
        if (c >= L'0' && c <= L'9') raw = (raw << 4) + static_cast<unsigned>(c - L'0');
        else if (c >= L'a' && c <= L'f') raw = (raw << 4) + static_cast<unsigned>(c - L'a' + 10);
        else return nullptr;
    }
    HANDLE handle = reinterpret_cast<HANDLE>(raw);
    return handle && GetFileType(handle) == FILE_TYPE_PIPE ? handle : nullptr;
}

bool readExact(HANDLE pipe, unsigned char* bytes, DWORD count, ULONGLONG deadline) {
    while (count && GetTickCount64() < deadline) {
        DWORD available = 0, read = 0;
        if (!PeekNamedPipe(pipe, nullptr, 0, nullptr, &available, nullptr)) return false;
        if (!available) { Sleep(5); continue; }
        if (!ReadFile(pipe, bytes, available < count ? available : count, &read, nullptr) || !read) return false;
        count -= read;
        bytes += read;
    }
    return count == 0;
}

bool writeFrame(HANDLE pipe, const Frame& frame) {
    DWORD written = 0;
    return WriteFile(pipe, frame.data(), static_cast<DWORD>(frame.size()), &written, nullptr)
        && written == frame.size();
}

bool validUtf16(const std::vector<wchar_t>& input, bool allowNull) {
    for (size_t i = 0; i < input.size(); ++i) {
        const auto c = static_cast<unsigned>(input[i]);
        if (!allowNull && c == 0) return false;
        if (c >= 0xD800 && c <= 0xDBFF) {
            if (++i == input.size() || input[i] < 0xDC00 || input[i] > 0xDFFF) return false;
        } else if (c >= 0xDC00 && c <= 0xDFFF) return false;
    }
    return true;
}

bool validEnvironment(const std::vector<wchar_t>& input) {
    if (input.size() < 2 || input.back() != 0 || input[input.size() - 2] != 0) return false;
    if (input.size() == 2) return true;
    const wchar_t* previous = nullptr;
    int previousSize = 0;
    for (const wchar_t* p = input.data(); p < input.data() + input.size() - 1;) {
        if (!*p) return false;
        const wchar_t* eq = std::wcschr(p + (*p == L'=' ? 1 : 0), L'=');
        if (!eq || eq == p || (previous &&
            CompareStringOrdinal(previous, previousSize, p, static_cast<int>(eq - p), TRUE) != CSTR_LESS_THAN))
            return false;
        previous = p;
        previousSize = static_cast<int>(eq - p);
        p += std::wcslen(p) + 1;
    }
    return true;
}

bool readBootstrap(HANDLE pipe, Id& launch, std::array<std::vector<wchar_t>, 4>& fields) {
    static_assert(sizeof(wchar_t) == 2, "Windows UTF-16 required");
    const auto deadline = GetTickCount64() + budget;
    unsigned char header[36]{};
    if (!readExact(pipe, header, sizeof header, deadline) || std::memcmp(header, "BJS1", 4) ||
        !nonzero(header + 4, launch.size())) return false;
    std::memcpy(launch.data(), header + 4, launch.size());
    DWORD remaining = maxPayload;
    for (size_t index = 0; index < fields.size(); ++index) {
        const DWORD length = get32(header + 20 + 4 * index);
        if (!length || (length & 1) || length > remaining) return false;
        remaining -= length;
    }
    for (size_t index = 0; index < fields.size(); ++index) {
        const DWORD length = get32(header + 20 + 4 * index);
        auto& field = fields[index];
        field.resize(length / sizeof(wchar_t));
        if (!readExact(pipe, reinterpret_cast<unsigned char*>(field.data()), length, deadline) ||
            !validUtf16(field, index == 3)) return false;
        if (index != 3) field.push_back(0);
    }
    return validEnvironment(fields[3]);
}

bool tokenInfo(HANDLE token, TOKEN_INFORMATION_CLASS key, std::vector<unsigned char>& output) {
    DWORD bytes = 0;
    GetTokenInformation(token, key, nullptr, 0, &bytes);
    if (!bytes) return false;
    output.resize(bytes);
    return GetTokenInformation(token, key, output.data(), bytes, &bytes) != FALSE;
}

bool sameTokenContext(HANDLE child) {
    HANDLE first = nullptr, second = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &first)) return false;
    Handle supervisor(first);
    if (!OpenProcessToken(child, TOKEN_QUERY, &second)) return false;
    Handle root(second);
    std::vector<unsigned char> a, b;
    if (!tokenInfo(first, TokenUser, a) || !tokenInfo(second, TokenUser, b) ||
        !EqualSid(reinterpret_cast<TOKEN_USER*>(a.data())->User.Sid,
                  reinterpret_cast<TOKEN_USER*>(b.data())->User.Sid)) return false;
    if (!tokenInfo(first, TokenIntegrityLevel, a) || !tokenInfo(second, TokenIntegrityLevel, b) ||
        !EqualSid(reinterpret_cast<TOKEN_MANDATORY_LABEL*>(a.data())->Label.Sid,
                  reinterpret_cast<TOKEN_MANDATORY_LABEL*>(b.data())->Label.Sid)) return false;
    if (!tokenInfo(first, TokenSessionId, a) || !tokenInfo(second, TokenSessionId, b) || a != b) return false;
    if (!tokenInfo(first, TokenIsAppContainer, a) || !tokenInfo(second, TokenIsAppContainer, b) || a != b)
        return false;
    if (get32(a.data())) {
        if (!tokenInfo(first, TokenAppContainerSid, a) || !tokenInfo(second, TokenAppContainerSid, b) ||
            !EqualSid(reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(a.data())->TokenAppContainer,
                      reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(b.data())->TokenAppContainer)) return false;
    }
    if (!tokenInfo(first, TokenStatistics, a) || !tokenInfo(second, TokenStatistics, b)) return false;
    const LUID x = reinterpret_cast<TOKEN_STATISTICS*>(a.data())->AuthenticationId;
    const LUID y = reinterpret_cast<TOKEN_STATISTICS*>(b.data())->AuthenticationId;
    return x.LowPart == y.LowPart && x.HighPart == y.HighPart &&
        IsTokenRestricted(first) == IsTokenRestricted(second);
}

bool emptyJob(HANDLE job, bool& empty) {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
    if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &accounting,
                                  sizeof accounting, nullptr)) return false;
    empty = accounting.ActiveProcesses == 0;
    return true;
}

int supervise(HANDLE read, HANDLE write) {
    if (read == write || !SetHandleInformation(read, HANDLE_FLAG_INHERIT, 0) ||
        !SetHandleInformation(write, HANDLE_FLAG_INHERIT, 0)) return 2;
    Id launch{}, jobId{};
    std::array<std::vector<wchar_t>, 4> fields;
    if (!readBootstrap(read, launch, fields) ||
        BCryptGenRandom(nullptr, jobId.data(), static_cast<ULONG>(jobId.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0 ||
        !nonzero(jobId.data(), jobId.size())) return 2;
    Handle job(CreateJobObjectW(nullptr, nullptr));
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!job.value || !SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof limits))
        return 2;

    HANDLE streams[]{GetStdHandle(STD_INPUT_HANDLE),GetStdHandle(STD_OUTPUT_HANDLE),GetStdHandle(STD_ERROR_HANDLE)};
    for (HANDLE stream : streams) {
        if (stream == read || stream == write || GetFileType(stream) != FILE_TYPE_PIPE) return 2;
    }
    Attributes attributes;
    if (!attributes.initialize() ||
        !UpdateProcThreadAttribute(attributes.list, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &job.value,
                                  sizeof job.value, nullptr, nullptr) ||
        !UpdateProcThreadAttribute(attributes.list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, streams,
                                  sizeof streams, nullptr, nullptr)) return 2;
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof startup;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    startup.StartupInfo.wShowWindow = SW_HIDE;
    startup.StartupInfo.hStdInput = streams[0];
    startup.StartupInfo.hStdOutput = streams[1];
    startup.StartupInfo.hStdError = streams[2];
    startup.lpAttributeList = attributes.list;
    PROCESS_INFORMATION process{};
    BOOL ambient = FALSE, member = FALSE;
    if (!IsProcessInJob(GetCurrentProcess(), nullptr, &ambient) ||
        !CreateProcessW(fields[0].data(), fields[1].data(), nullptr, nullptr, TRUE,
                        CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
                        fields[3].data(), fields[2].data(), &startup.StartupInfo, &process)) return 2;
    Handle root(process.hProcess), thread(process.hThread);
    for (HANDLE stream : streams) CloseHandle(stream);
    if (!IsProcessInJob(root.value, job.value, &member) || !member || !sameTokenContext(root.value) ||
        ResumeThread(thread.value) != 1) return 2;
    // The creation flags supply no breakaway. A helper already in an ambient
    // job keeps that ambient association when creating its nested root.
    thread.reset();
    Frame reply{};
    reply[0] = 1;
    reply[1] = 1;
    std::memcpy(reply.data() + 4, launch.data(), launch.size());
    std::memcpy(reply.data() + 20, jobId.data(), jobId.size());
    put32(reply, 52, process.dwProcessId);
    if (!writeFrame(write, reply)) return 2;

    ULONGLONG drainDeadline = 0, stopDeadline = 0;
    for (;;) {
        DWORD available = 0;
        if (!PeekNamedPipe(read, nullptr, 0, nullptr, &available, nullptr)) return 2;
        if (available) {
            if (stopDeadline || available > 64) return 2;
            stopDeadline = GetTickCount64() + budget;
            Frame request{};
            if (!readExact(read, request.data(), static_cast<DWORD>(request.size()), stopDeadline) ||
                request[0] != 1 || request[1] != 2 || request[2] || request[3] ||
                std::memcmp(request.data() + 4, reply.data() + 4, 32) ||
                !nonzero(request.data() + 36, 16) || get32(request.data() + 52) != process.dwProcessId ||
                get32(request.data() + 56) || get32(request.data() + 60)) return 2;
            std::memcpy(reply.data() + 36, request.data() + 36, 16);
            if (!TerminateJobObject(job.value, ERROR_CANCELLED)) return 2;
        }
        const DWORD signal = WaitForSingleObject(root.value, 0);
        if (signal == WAIT_OBJECT_0) {
            if (!drainDeadline) drainDeadline = GetTickCount64() + budget;
            bool empty = false;
            if (!emptyJob(job.value, empty)) return 2;
            if (empty) {
                DWORD exitCode = 0;
                if (!GetExitCodeProcess(root.value, &exitCode)) return 2;
                if (!PeekNamedPipe(read, nullptr, 0, nullptr, &available, nullptr)) return 2;
                if (available) {
                    if (stopDeadline) return 2;
                    continue;
                }
                const auto deadline = stopDeadline ? stopDeadline : drainDeadline;
                if (GetTickCount64() >= deadline) return 2;
                reply[1] = stopDeadline ? 3 : 4;
                put32(reply, 56, exitCode);
                return writeFrame(write, reply) ? 0 : 2;
            }
        } else if (signal != WAIT_TIMEOUT) return 2;
        const auto deadline = stopDeadline ? stopDeadline : drainDeadline;
        if (deadline && GetTickCount64() >= deadline) return 2;
        Sleep(5);
    }
}
}

int wmain(int argc, wchar_t** argv) {
    if (argc != 4 || std::wcscmp(argv[1], L"--bridge-job-v1") != 0) return 2;
    Handle read(endpoint(argv[2]));
    HANDLE out = endpoint(argv[3]);
    if (!read.value || !out || out == read.value) return 2;
    Handle write(out);
    try { return supervise(read.value, write.value); }
    catch (...) { return 2; }
}
