#!/usr/bin/env node
// Offline installer. Never execute code or resolve dependencies from the payload.
import { createHash } from 'node:crypto'
import {
  chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const home = homedir()
const packages = join(home, '.dsh/profiles/desktop/node_modules')
const archive = join(home, '.dsh/backups/dsh-mnemon-confirmation')
const specs = [
  {
    name: 'dsh-mnemon-source-runtime', version: '0.5.30',
    metadata: '9d7dee46e0e95116da991f1228283435c90b11173e5cdfe15bc49b177b1c658f',
    original: '27902e1c458a0e1f6584787d8c82e4458d5597154a521c53a52796596611f500',
    first: '505dbcbd47ac68dd37dbe38b20413a64cabf0bfd91ec6bb8f65962a70b96e0c2',
    required: ['index.js', 'client.js', 'contracts.js', 'types/client.d.ts'],
    marker: ['index.js', 'confirmation-mutate'],
  },
  {
    name: 'dsh-mnemon', version: '0.5.67',
    metadata: '756a2921e4fb9e57741c4fceed95e94983e427ede0ccef96fff2647320f7c942',
    original: '558f118592ce0cad800e61b8e37c06821b266e0386adafb57dffd278132415f6',
    first: '49233d79b3d1a3ed8aad1e748288d3b6072496c87c0e83fc9a84a432dabb859a',
    firstClient: '2ecb2e8a370e80f0260b57145103bf7d8ec9897b724765e556e46e432937ca1b',
    required: ['index.js', 'client.js', 'core.js', 'bundle.js', 'starter.js', 'types/src/index.d.ts'],
    marker: ['client.js', 'dsh-mnemon/memory-confirmation'],
  },
]
const sha = data => createHash('sha256').update(data).digest('hex')
const firstManifest = { schema: 1, packages: specs.map(s => ({ name: s.name, version: s.version, sha256: s.first })) }
const backupFor = manifest => join(archive, sha(JSON.stringify(manifest)).slice(0, 20))
const check = (ok, message) => { if (!ok) throw new Error(message) }
function directory(path) {
  check(lstatSync(path).isDirectory(), '预期为真实目录，拒绝链接或其他文件：' + path)
  return path
}
function file(path) {
  check(lstatSync(path).isFile(), '拒绝读取链接或特殊文件：' + path)
  return readFileSync(path)
}
function tree(dir, clientHash) {
  directory(dir)
  const files = []
  function walk(relative) {
    for (const name of readdirSync(join(dir, relative)).sort()) {
      const path = join(relative, name)
      const absolute = join(dir, path)
      if (lstatSync(absolute).isDirectory()) walk(path)
      else files.push([path, path === 'client.js' && clientHash ? clientHash : sha(file(absolute))])
    }
  }
  walk('')
  return sha(JSON.stringify(files))
}
function subdir(root, ...parts) {
  let current = directory(root)
  for (const name of parts) current = directory(join(current, name))
  return current
}
function lib(parent, spec) { return subdir(parent, spec.name, 'lib') }
function validatePackage(spec) {
  const path = subdir(packages, spec.name)
  const bytes = file(join(path, 'package.json'))
  const meta = JSON.parse(bytes)
  check(meta.name === spec.name && meta.version === spec.version,
    spec.name + ' 需要版本 ' + spec.version + '，实际为 ' + meta.name + ' ' + meta.version + '。已停止。')
  check(sha(bytes) === spec.metadata, spec.name + ' 的 package.json 已变化，已停止。')
}
function verify(dir, expected) {
  check(tree(dir) === expected, '文件摘要不匹配，已停止：' + dir)
}
function describePayload() {
  const payload = subdir(root, 'payload')
  return {
    schema: 1,
    packages: specs.map(spec => {
      const path = lib(payload, spec)
      const digest = tree(path)
      for (const required of spec.required) check(file(join(path, required)).length > 0, '缺少构建文件：' + required)
      check(file(join(path, spec.marker[0])).includes(spec.marker[1]), '缺少记忆确认改动：' + spec.name)
      check(digest !== spec.original, '安装包仍为原版：' + spec.name)
      if (spec.firstClient) {
        check(digest !== spec.first && tree(path, spec.firstClient) === spec.first,
          '第二版只允许主插件的 client.js 发生变化。')
      } else check(digest === spec.first, '第二版 runtime 与第一版不一致。')
      return { name: spec.name, version: spec.version, sha256: digest }
    }),
  }
}
function readManifest() {
  const info = JSON.parse(file(join(root, 'manifest.json')))
  check(info.schema === 1 && info.packages?.length === specs.length, '安装清单无效。')
  specs.forEach((spec, i) => {
    const entry = info.packages[i]
    check(entry.name === spec.name && entry.version === spec.version && /^[0-9a-f]{64}$/.test(entry.sha256)
      && entry.sha256 !== spec.original && (spec.firstClient ? entry.sha256 !== spec.first : entry.sha256 === spec.first),
      '安装清单无效：' + spec.name)
    spec.modified = entry.sha256
  })
  return info
}
function copyTree(source, target, hash) {
  cpSync(source, target, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true })
  verify(target, hash)
}
function verifyBackup(backup, manifest) {
  check(existsSync(backup), '缺少匹配的原版备份，已停止：' + backup)
  subdir(home, '.dsh', 'backups', 'dsh-mnemon-confirmation')
  directory(backup)
  check(JSON.stringify(JSON.parse(file(join(backup, 'manifest.json')))) === JSON.stringify(manifest), '原版备份清单不匹配。')
  for (const spec of specs) verify(lib(backup, spec), spec.original)
}
function backupOriginals(backup, originals) {
  const temp = mkdtempSync(join(archive, '.preparing-'))
  try {
    for (const spec of specs) copyTree(lib(originals, spec), join(temp, spec.name, 'lib'), spec.original)
    for (const name of ['install.mjs', 'manifest.json', '回退.command']) {
      const source = join(root, name)
      const target = join(temp, name)
      copyFileSync(source, target)
      check(sha(file(source)) === sha(file(target)), '复制回退工具失败。')
    }
    chmodSync(join(temp, '回退.command'), 0o755)
    renameSync(temp, backup)
  } finally {
    if (existsSync(temp)) rmSync(temp, { recursive: true, force: true })
  }
}
// V1 and V2 share every file except client.js. On an upgrade preserve all
// other file and directory identities, including the entire runtime package.
function upgradeClient() {
  const main = specs[1]
  const parent = subdir(packages, main.name)
  const live = join(lib(packages, main), 'client.js')
  const stage = mkdtempSync(join(parent, '.mnemon-client-'))
  const previous = join(stage, 'previous')
  const next = join(stage, 'next')
  let swapped = false
  let keep = false
  const verifyState = key => {
    for (const spec of specs) {
      validatePackage(spec)
      verify(lib(packages, spec), spec[key])
    }
  }
  try {
    copyFileSync(live, previous)
    check(sha(file(previous)) === main.firstClient, '原客户端文件与第一版不匹配。')
    copyFileSync(join(main.source, 'client.js'), next)
    const newHash = sha(file(next))
    check(tree(lib(packages, main), newHash) === main.modified, '待安装客户端文件摘要不匹配。')
    verifyState('first')
    renameSync(next, live)
    swapped = true
    verifyState('modified')
    console.log('已更新 dsh-mnemon/lib/client.js', newHash)
  } catch (error) {
    if (swapped) {
      try {
        validatePackage(main)
        check(tree(lib(packages, main)) === main.modified, '客户端已被其他操作修改。')
        renameSync(previous, live)
        verify(lib(packages, main), main.first)
      } catch {
        keep = true
        throw new Error(error.message + '\n自动恢复未完成。第一版客户端保留在：' + previous)
      }
    }
    throw error
  } finally {
    if (!keep) rmSync(stage, { recursive: true, force: true })
  }
}
function update(list, rollback) {
  const stages = []
  try {
    // Stage and verify both copies before touching either live directory.
    for (const spec of list) {
      const parent = subdir(packages, spec.name)
      const stage = mkdtempSync(join(parent, '.mnemon-stage-'))
      const item = { spec, stage, live: join(parent, 'lib'), old: join(stage, 'original'), next: join(stage, 'new') }
      stages.push(item)
      copyTree(spec.source, item.next, spec.expected)
    }
    for (const item of stages) {
      const { spec, live, old, next } = item
      validatePackage(spec)
      verify(live, spec.current)
      verify(next, spec.expected)
      renameSync(live, old)
      item.moved = true
      renameSync(next, live)
      item.swapped = true
      verify(live, spec.expected)
      console.log(rollback ? '已回退' : '已安装', spec.name, spec.version, spec.expected)
    }
    for (const spec of specs) {
      validatePackage(spec)
      verify(lib(packages, spec), spec.expected)
    }
  } catch (error) {
    const failed = []
    for (const item of stages.toReversed()) {
      if (!item.moved) continue
      try {
        validatePackage(item.spec)
        verify(item.old, item.spec.current)
        if (item.swapped) { verify(item.live, item.spec.expected); renameSync(item.live, item.next) }
        renameSync(item.old, item.live)
        verify(item.live, item.spec.current)
      } catch {
        item.keep = true
        failed.push(item.stage)
      }
    }
    if (failed.length) throw new Error(error.message + '\n自动恢复未完成。已保留临时目录：' + failed.join('、'))
    throw new Error(error.message + '\n本次变更已撤销。')
  } finally {
    for (const item of stages) {
      if (!item.keep) rmSync(item.stage, { recursive: true, force: true })
    }
  }
}
function run(command) {
  if (command === 'prepare') {
    const payload = describePayload()
    const path = join(root, 'manifest.json')
    if (existsSync(path)) file(path)
    writeFileSync(path, JSON.stringify(payload, null, 2) + '\n')
    console.log('已生成安装包清单', path)
    return
  }
  check(['check', 'install', 'rollback'].includes(command), '请指定 check、install 或 rollback。')
  const manifest = readManifest()
  const rollback = command === 'rollback'
  if (!rollback) check(JSON.stringify(describePayload()) === JSON.stringify(manifest), '安装包文件摘要与清单不匹配，已停止。')
  const firstBackup = backupFor(firstManifest)
  const backup = backupFor(manifest)
  subdir(home, '.dsh', 'profiles', 'desktop', 'node_modules')
  for (const spec of specs) {
    validatePackage(spec)
    spec.current = tree(lib(packages, spec))
    check([spec.original, spec.first, spec.modified].includes(spec.current), spec.name + ' 的 lib 已被其他版本或改动替换，已停止。')
    spec.expected = rollback ? spec.original : spec.modified
    spec.source = join(rollback ? backup : join(root, 'payload'), spec.name, 'lib')
    console.log(spec.name, spec.version, spec.current)
  }
  const pending = specs.filter(spec => spec.current !== spec.expected)
  const pristine = specs.every(spec => spec.current === spec.original)
  const first = specs.every(spec => spec.current === spec.first)
  const second = specs.every(spec => spec.current === spec.modified)
  check(pristine || first || second, '两个包来自不同版本，已停止。')
  console.log('当前版本', pristine ? '原版' : first ? '记忆确认第一版' : '记忆确认第二版')
  if (first) verifyBackup(firstBackup, firstManifest)
  if (second || existsSync(backup)) verifyBackup(backup, manifest)
  if (command === 'check') {
    console.log('版本与文件摘要校验通过。')
    return
  }
  if (rollback && pristine) { console.log('当前均为原版，无需回退。'); return }
  for (const dir of [join(home, '.dsh/backups'), archive]) {
    if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 })
    directory(dir)
  }
  const lock = join(archive, '.busy')
  check(!existsSync(lock), '已有安装或回退任务在运行，请检查：' + lock)
  mkdirSync(lock, { mode: 0o700 })
  try {
    if (first) verifyBackup(firstBackup, firstManifest)
    if (!existsSync(backup)) {
      check(first || (!rollback && pristine), '找不到本次安装的原版备份，已停止。')
      backupOriginals(backup, first ? firstBackup : packages)
    }
    verifyBackup(backup, manifest)
    console.log('原版备份', backup)
    if (!pending.length) { console.log('本版本已安装，未重复写入。'); return }
    if (first && !rollback) upgradeClient()
    else update(rollback ? pending.toReversed() : pending, rollback)
    console.log('已核对两个包的文件摘要。下次正常启动 DSH 时生效，未重启应用。')
  } finally { rmdirSync(lock) }
}
try {
  check(Number(process.versions.node.split('.')[0]) >= 20, '需要 Node.js 20 或更高版本。')
  run(process.argv[2])
} catch (error) {
  console.error('未完成：' + error.message)
  process.exitCode = 1
}
