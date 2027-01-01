#!/usr/bin/env bun
/**
 * 构建脚本 - 打包为 JS bundle（全量 CLI + 独立无 TUI agy-seat-runtime.mjs）
 */
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "fs";

const pkg = await Bun.file("package.json").json();
const version = pkg.version;

console.log(`Building Tako CLI v${version}...`);

// Stub react-devtools-core（ink 的 optional devDependency，15MB，只在 dev 模式用）
// 创建空 stub 让 bundler resolve + inline，运行时 ink 的 try/catch 会静默跳过
const stubDir = "node_modules/react-devtools-core";
mkdirSync(stubDir, { recursive: true });
writeFileSync(`${stubDir}/index.js`, "export default {initialize(){},connectToDevTools(){}};");
writeFileSync(`${stubDir}/package.json`, '{"name":"react-devtools-core","version":"0.0.0","main":"index.js"}');

rmSync("dist", { recursive: true, force: true });

const result = await Bun.build({
  entrypoints: ["src/index.ts"],
  outdir: "dist",
  splitting: true,
  format: "esm",
  naming: {
    entry: "index.js",
    chunk: "chunks/[name]-[hash].[ext]",
  },
  minify: true,
  target: "bun" as const,
  define: {
    "process.env.VERSION": JSON.stringify(version),
  },
});

if (!result.success) {
  console.error("CLI Build failed:");
  result.logs.forEach((log) => console.error(log));
  process.exit(1);
}

const entryFile =
  result.outputs.find((o) => o.path.endsWith("/dist/index.js") || o.path.endsWith("\\dist\\index.js")) ??
  result.outputs[0];
const size = (entryFile.size / 1024).toFixed(2);
const totalSize = (result.outputs.reduce((acc, o) => acc + o.size, 0) / 1024).toFixed(2);
console.log(`  ✓ dist/index.js (${size} KB headless entry, ${totalSize} KB total across ${result.outputs.length} chunks)`);

let content = await Bun.file("dist/index.js").text();
if (!content.startsWith("#!/usr/bin/env bun")) {
  content = "#!/usr/bin/env bun\n" + content;
  await Bun.write("dist/index.js", content);
  console.log("  ✓ 已为 dist/index.js 添加 bun shebang");
}

const runtimeResult = await Bun.build({
  entrypoints: ["src/clients/agy-seat/runtime-entry.ts"],
  outdir: "dist",
  splitting: false,
  format: "esm",
  naming: {
    entry: "agy-seat-runtime.mjs",
  },
  minify: true,
  target: "node" as const,
  packages: "bundle" as const,
  define: {
    "process.env.VERSION": JSON.stringify(version),
  },
});

if (!runtimeResult.success) {
  console.error("Standalone agy-seat-runtime build failed:");
  runtimeResult.logs.forEach((log) => console.error(log));
  process.exit(1);
}

let runtimeContent = await Bun.file("dist/agy-seat-runtime.mjs").text();
runtimeContent = `#!/usr/bin/env node\n${runtimeContent.replace(/^#!.*\r?\n/, "")}`;
await Bun.write("dist/agy-seat-runtime.mjs", runtimeContent);
chmodSync("dist/agy-seat-runtime.mjs", 0o755);
const runtimeBytes = Bun.file("dist/agy-seat-runtime.mjs").size;
console.log(`  ✓ dist/agy-seat-runtime.mjs (${(runtimeBytes / 1024).toFixed(2)} KB standalone Node/Bun runtime)`);
