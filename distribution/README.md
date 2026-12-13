# 构建记忆确认版

仓库保留上游包名、版本号和 MIT 授权。当前发布标签为 `v0.5.67-confirm.2`，基线为 `d37f9d8c173dcdeff6465d5ac255c9a9a2a7c497`。主插件和 Runtime 使用配套的确认接口，需一起构建。

## 从仓库根目录构建

使用 Node.js 22.19 以上的 22.x 版本或 24.x、pnpm 和 Python 3。发布时使用 Node.js 22.23.2。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
pnpm --config.ignore-workspace-cycles=true --workspace-concurrency=4 -r run build
pnpm run typecheck
pnpm exec vitest run tests/confirmation-host.spec.ts tests/confirmation-store.test.ts tests/confirmation-projection.spec.ts tests/confirmation-rewrite.spec.ts tests/memory-confirmation-ui.test.tsx
python3 distribution/build_release.py
```

构建脚本只读取本仓库的安装脚本、许可证及两个 `lib` 目录，向本地临时构建目录输出安装 ZIP、回退 ZIP 和校验值，不安装到当前用户配置。安装命令使用包内的清单核对文件。改变构建工具或源码可能导致构建摘要变化。

## 发布验证

- 常驻入口版通过 176 项相关测试，包含聊天入口、草稿编辑、选版、跨项目隔离、忽略和找回、替换删除、只读限制和逐条确认。
- DSH 0.3.0-rc.1 内置宿主在临时 Web 配置下使用模拟模型通过 15 步交互检查。核对了新对话入口、候选计数、确认前正式库为空、只保存所选版本、处理完仍能打开、明确要求记住的新增原文直存。
- 检查使用了受控模型调用。自然对话中是否有候选取决于模型和上游复盘策略。未验证其他 DSH 版本、操作系统或所有第三方记忆服务。

原项目的通用开发文档见 [中文说明](../README.zh-CN.md)。
