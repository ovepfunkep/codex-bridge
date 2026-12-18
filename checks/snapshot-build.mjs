import { readFile, realpath, stat } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const optionalRuntimeModules = new Set(["@cfworker/json-schema", "supports-color", "source-map-support", "@microsoft/typescript-etw"]);

function snapshotResolver(root) {
  function assertInside(path) {
    const local = relative(root, path);
    if (isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) {
      throw Error("Resolved module is outside the build snapshot.");
    }
  }
  async function physical(path) {
    assertInside(path);
    const resolved = await realpath(path);
    assertInside(resolved);
    return resolved;
  }
  async function input(path) {
    try { return await stat(await physical(path)); }
    catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    }
  }
  async function packageManifest(directory) {
    const path = join(directory, "package.json");
    return (await input(path))?.isFile() ? JSON.parse(await readFile(await physical(path), "utf8")) : {};
  }
  async function file(path) {
    for (const suffix of ["", ".js", ".json"]) {
      const candidate = path + suffix;
      if ((await input(candidate))?.isFile()) return physical(candidate);
    }
  }
  async function local(path) {
    const exact = await file(path);
    if (exact) return exact;
    if (!(await input(path))?.isDirectory()) return;
    const { main } = await packageManifest(path);
    if (typeof main === "string" && main) {
      const target = resolve(path, main);
      const entry = await file(target) ?? await file(join(target, "index"));
      if (entry) return entry;
    }
    return file(join(path, "index"));
  }
  async function modulePath(specifier, importer) {
    assertInside(importer);
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      const path = resolve(dirname(importer), specifier);
      const found = await local(path);
      return found ?? (path.endsWith(".js") ? file(path.slice(0, -3) + ".ts") : undefined);
    }
    const name = /^(?:@[\w.-]+\/)?[\w-][\w.-]*(?=\/|$)/.exec(specifier)?.[0];
    if (!name || specifier.split("/").some(part => part === "." || part === ".." || part.includes("\\"))) {
      throw Error("Unsupported build module specifier: " + specifier);
    }
    for (let directory = dirname(importer); ; directory = dirname(directory)) {
      const modules = join(directory, "node_modules");
      const candidate = join(modules, name);
      if ((await input(candidate))?.isDirectory()) {
        const path = await physical(candidate);
        const manifest = await packageManifest(path);
        if (manifest.exports != null) {
          if (manifest.name !== name) throw Error("Unexpected build package name: " + name);
          // Resolve the package's own exports from its scope. Node handles conditional exports
          // and subpath patterns without searching ancestor node_modules for this package.
          return physical(createRequire(join(path, "package.json")).resolve(specifier));
        }
        return local(join(path, specifier.slice(name.length)));
      }
      if (relative(root, directory) === "") return;
    }
  }
  return { physical, modulePath };
}

// Every entry and dependency uses the same namespace. The native esbuild resolver
// otherwise walks unreadable ancestor directories under MXC.
export function snapshotInputs(root) {
  const { physical, modulePath } = snapshotResolver(root);
  return {
    name: "isolated-bridge-inputs",
    setup(worker) {
      worker.onResolve({ filter: /.*/ }, async args => {
        if (isBuiltin(args.path)) return { path: args.path, external: true };
        const path = args.kind === "entry-point" ? await physical(resolve(root, args.path)) : await modulePath(args.path, args.importer);
        if (!path) {
          if (optionalRuntimeModules.has(args.path) && (args.kind === "require-call" || args.kind === "dynamic-import")) {
            return { path: args.path, external: true };
          }
          throw Error("Input module could not be resolved: " + args.path);
        }
        return { path, namespace: "bridge-input" };
      });
      worker.onLoad({ filter: /.*/, namespace: "bridge-input" }, async ({ path }) => {
        const extension = extname(path);
        const loader = extension === ".ts" ? "ts" : extension === ".json" ? "json" : "js";
        return { contents: await readFile(await physical(path)), loader };
      });
    },
  };
}

export async function buildSnapshot(entryPoints, options) {
  const root = await realpath(join(import.meta.dirname, ".."));
  const esbuild = await snapshotResolver(root).modulePath("esbuild", import.meta.filename);
  if (!esbuild) throw Error("The build snapshot has no esbuild dependency.");
  const { default: { build } } = await import(pathToFileURL(esbuild));
  return build({
    ...options, absWorkingDir: root, entryPoints, bundle: true, platform: "node", target: "node24",
    format: "esm", tsconfigRaw: {}, plugins: [snapshotInputs(root)],
  });
}
