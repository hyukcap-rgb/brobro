// 회귀 테스트 실행기: 테스트를 묶어 임시 폴더에 두고 node --test로 돌린다. 추가 패키지가 필요 없다.
import { spawnSync } from "node:child_process";
import { cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, ".test-build");
await rm(out, { recursive: true, force: true });
await mkdir(path.join(out, "dist"), { recursive: true });
// 추출기는 묶인 파일 옆의 ../scripts를 찾는다(배포본과 같은 배치).
await cp(path.join(root, "scripts"), path.join(out, "scripts"), { recursive: true });
await build({
  entryPoints: { missed: path.join(root, "test/keyword-missed-boq.test.ts"), double: path.join(root, "test/double-check.test.ts"), pending: path.join(root, "test/pending.test.ts"), design: path.join(root, "test/no-miss-design.test.ts") },
  bundle: true,
  platform: "node",
  format: "esm",
  outdir: path.join(out, "dist"),
  outExtension: { ".js": ".mjs" },
  external: ["pg-native", "@aws-sdk/*", "nodemailer", "*.node"],
  // build.mjs와 같은 머리말: CommonJS 패키지가 ESM 묶음 안에서도 돌게 한다.
  banner: {
    js: `import { createRequire as __bannerCrReq } from 'node:module';
import __bannerPath from 'node:path';
import __bannerUrl from 'node:url';
globalThis.require = __bannerCrReq(import.meta.url);
globalThis.__filename = __bannerUrl.fileURLToPath(import.meta.url);
globalThis.__dirname = __bannerPath.dirname(globalThis.__filename);`,
  },
  logLevel: "error",
});
const result = spawnSync(process.execPath, ["--test", path.join(out, "dist/missed.mjs"), path.join(out, "dist/double.mjs"), path.join(out, "dist/pending.mjs"), path.join(out, "dist/design.mjs")], {
  stdio: "inherit",
  // 데이터베이스에는 접속하지 않는다. 모듈이 주소가 있는지만 확인하므로 가짜 값을 준다.
  env: { ...process.env, NODE_ENV: "production", LOG_LEVEL: "error", DATABASE_URL: "postgres://test:test@127.0.0.1:1/test", TEST_FIXTURES: path.join(root, "test/fixtures") },
});
await rm(out, { recursive: true, force: true });
process.exit(result.status ?? 1);
