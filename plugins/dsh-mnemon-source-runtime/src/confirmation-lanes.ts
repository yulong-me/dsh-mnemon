import { lstatSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { MemoryOperationScope } from 'dsh-mnemon/contracts'
import * as sdk from 'dsh-mnemon/extension-sdk'
import { RUNTIME_DIRECTORY, RUNTIME_MEMORIES_FILE, type RuntimeMemoryEntry, type RuntimeMemoryMutation, type RuntimeMemoryTarget } from './contracts.ts'
import { RuntimeMemoryController } from './controller.ts'

type Lane = 'project' | 'all'
interface Location {
  lane: Lane
  directory: string
  targets: RuntimeMemoryTarget[]
}

/** Only the Host supplies the root. Never resolve directories or filenames from a card. */
export class ConfirmationLanes {
  private readonly readers = new Map<string, RuntimeMemoryController>()
  constructor(private readonly root: string, private readonly native: RuntimeMemoryController) {
    if (!isAbsolute(root) || root.includes('\0')) throw new Error('confirmationRoot must be an absolute directory')
  }

  private locations(scope: MemoryOperationScope): Location[] {
    const local = scope.storage === 'workspace' || scope.storage === 'workspaces'
    const globalUser = this.native.userSourcePath !== this.native.sourcePath
    const locations: Location[] = []
    if (local) locations.push({
      lane: 'all', directory: join(this.root, 'all'), targets: globalUser ? ['memory'] : ['memory', 'user'],
    })
    if ((!local || globalUser) && scope.workspaceId && isAbsolute(scope.workspaceId)) {
      const id = sdk.workspaceStorageId(scope.workspaceId)
      locations.push({
        lane: 'project', directory: join(this.root, 'projects', id), targets: local ? ['user'] : ['memory', 'user'],
      })
    }
    return locations
  }

  private open(location: Location, create: boolean): RuntimeMemoryController | undefined {
    const { directory, lane } = location
    // An absent supplement is normal. Reading it must not bootstrap a store or repair projections.
    const runtime = join(directory, RUNTIME_DIRECTORY)
    for (const path of [this.root, ...(lane === 'project' ? [join(this.root, 'projects')] : []), directory, runtime]) {
      const info = lstatSync(path, { throwIfNoEntry: false })
      if (info && !info.isDirectory()) throw new Error('Invalid confirmed memory directory')
      if (!info && !create) return undefined
    }
    const source = lstatSync(join(runtime, RUNTIME_MEMORIES_FILE), { throwIfNoEntry: false })
    if (source && !source.isFile()) throw new Error('Invalid confirmed memory file')
    if (!source && !create) return undefined
    const cached = this.readers.get(directory)
    if (source && cached) return cached
    const controller = new RuntimeMemoryController({ effectiveDataDir: () => directory }, undefined, this.native.limits,
      undefined, !source && create)
    if (this.readers.size >= 32) this.readers.delete(this.readers.keys().next().value!)
    this.readers.set(directory, controller)
    return controller
  }

  read(scope: MemoryOperationScope): { lane: Lane; directory: string; entries: RuntimeMemoryEntry[] }[] {
    return this.locations(scope).flatMap(location => {
      const controller = this.open(location, false)
      if (!controller) return []
      const entries = controller.snapshot().entries.filter(entry => location.targets.includes(entry.target))
      return entries.length ? [{ lane: location.lane, directory: location.directory, entries }] : []
    })
  }

  async mutate(scope: MemoryOperationScope, lane: unknown, mutation: RuntimeMemoryMutation) {
    let controller = this.native
    if (lane !== 'native') {
      const location = this.locations(scope).find(candidate => candidate.lane === lane && candidate.targets.includes(mutation.target))
      if (!location) throw new Error('这条记忆的范围已失效，请重新选择项目。')
      const store = this.open(location, mutation.action === 'add')
      if (!store) throw new Error('原记忆已变更，请刷新后重试。')
      controller = store
    }
    // Enforce the exact match under the same lock as the native write, even for a shared USER.md.
    return controller.mutateCommitted(mutation, { exact: true })
  }
}
