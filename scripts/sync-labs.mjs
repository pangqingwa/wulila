import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const hubDir = process.env.PHYSICS_HUB_DIR
  ? resolve(process.env.PHYSICS_HUB_DIR)
  : resolve(scriptDir, '..');
const rootDir = resolve(hubDir, '..');
const labsDir = join(hubDir, 'public', 'labs');
const registry = JSON.parse(await readFile(join(hubDir, 'src', 'data', 'chapters.json'), 'utf8'));
const registered = new Set(registry.map((chapter) => chapter.slug));

async function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

async function rewriteReferences(filePath) {
  const content = await readFile(filePath, 'utf8');
  const rewritten = content
    .replace(/(["'(])\/assets\//g, '$1./assets/')
    .replace(/(["'(])\/favicon\.svg/g, '$1./favicon.svg');
  if (rewritten !== content) await writeFile(filePath, rewritten, 'utf8');
  return { before: content, after: rewritten };
}

async function collectFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await collectFiles(path));
    else files.push(path);
  }
  return files;
}

const discovered = (await readdir(rootDir, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory() && entry.name.endsWith('-lab'))
  .map((entry) => entry.name)
  .sort();

const missing = discovered.filter((slug) => !registered.has(slug));
if (missing.length) {
  throw new Error(`章节注册表不一致。未注册：${missing.join(', ')}`);
}

const stagingDir = join(hubDir, 'public', `.labs-sync-${process.pid}`);
await rm(stagingDir, { recursive: true, force: true });
await mkdir(stagingDir, { recursive: true });
const reports = [];
let sourceCount = 0;
let prebuiltCount = 0;
let manifest;

try {
  for (const chapter of registry) {
    const source = join(rootDir, chapter.slug, 'dist');
    const prebuilt = join(labsDir, chapter.slug);
    const hasSource = await stat(join(source, 'index.html')).then(() => true, () => false);
    const hasPrebuilt = await stat(join(prebuilt, 'index.html')).then(() => true, () => false);

    if (!hasSource && !hasPrebuilt) {
      throw new Error(`${chapter.slug} 既没有可同步的 dist/index.html，也没有 public/labs/${chapter.slug}/index.html 预构建产物。`);
    }

    const input = hasSource ? source : prebuilt;
    if (hasSource) sourceCount += 1;
    else prebuiltCount += 1;

    const target = join(stagingDir, chapter.slug);
    await cp(input, target, { recursive: true });
    const htmlPath = join(target, 'index.html');
    const { before, after } = await rewriteReferences(htmlPath);
    if (!after.includes('./assets/')) throw new Error(`${chapter.slug} 构建 HTML 未找到可重写的资源路径。`);
    if (/["'(]\/assets\//.test(after)) throw new Error(`${chapter.slug} 仍残留绝对资源路径。`);

    let totalBytes = 0;
    let fileCount = 0;
    for (const file of await collectFiles(target)) {
      const info = await stat(file);
      totalBytes += info.size;
      fileCount += 1;
      if (file.endsWith('.css')) {
        const original = await readFile(file, 'utf8');
        const rewritten = original.replace(/url\((["']?)\/assets\//g, 'url($1./');
        if (rewritten !== original) await writeFile(file, rewritten, 'utf8');
      }
    }
    reports.push({
      slug: chapter.slug,
      title: chapter.title,
      fileCount,
      totalBytes,
      source: hasSource ? 'local-dist' : 'prebuilt',
      htmlRewritten: before !== after,
      indexSha256: await sha256(await readFile(htmlPath)),
    });
  }

  manifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    projectCount: reports.length,
    totalBytes: reports.reduce((sum, item) => sum + item.totalBytes, 0),
    labs: reports,
  };
  await writeFile(join(stagingDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  await rm(labsDir, { recursive: true, force: true });
  try {
    await rename(stagingDir, labsDir);
  } catch (error) {
    if (!['EPERM', 'EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
    await mkdir(labsDir, { recursive: true });
    for (const entry of await readdir(stagingDir)) {
      await cp(join(stagingDir, entry), join(labsDir, entry), { recursive: true });
    }
    await rm(stagingDir, { recursive: true, force: true });
  }
} catch (error) {
  await rm(stagingDir, { recursive: true, force: true });
  throw error;
}

console.log(`已同步 ${reports.length} 个物理实验项目到 public/labs/（${(manifest.totalBytes / 1024 / 1024).toFixed(1)} MB）。`);
console.log(`来源：本地构建 ${sourceCount} 个，预构建产物 ${prebuiltCount} 个。`);
console.log(`门户目录：${hubDir}`);
console.log('资源路径已改为相对路径；原始项目源码未修改。');
