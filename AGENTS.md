# AGENTS.md

## Git

- 远端：`origin` = GitHub `DuanZGit/pi-thinking-zh`（fork），`upstream` = `cainiaoNO1/pi-personal`；默认分支 `main`
- 提交信息：`type(scope): 中文描述`（feat/fix/chore/docs/refactor/perf/test/revert），一个提交一件事，只 `git add <具体路径>`
- 推送：`git push origin <分支>`；回滚一律 `git revert <sha>`，不改写历史、不 force push 主干（pre-push hook 拦截）
