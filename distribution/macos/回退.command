#!/bin/zsh
set -u
cd -- "$0:A:h" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if command -v node >/dev/null 2>&1; then
  node ./install.mjs rollback
  result=$?
else
  print '未找到 Node.js。请使用已安装 Node.js 20 或更高版本的终端运行。'
  result=1
fi
if [[ -t 0 ]]; then
  read -r '?按回车键关闭…'
fi
exit "$result"
