# Publish checklist

Every step here is done by hand by the owner. No agent has published, pushed or posted anything.

## 1. Decide the GitHub owner and replace OWNER

The placeholder `OWNER` stands for the GitHub user or org. It appears in:

- `package.json`: `repository.url`, `homepage`, `bugs.url`, `mcpName`
- `llms.txt`: every link
- `CHANGELOG.md`: the release link at the bottom
- `launch/server.json`: `name`, `repository.url`
- `launch/registries.md`: commands and listing line
- `launch/show-hn.md`, `launch/x-thread.md`, `launch/mcp-community.md`: repo links
- `launch/publish-checklist.md`: this file

Find and replace, then check nothing is left:

```sh
grep -rln "OWNER" --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist . \
  | xargs sed -i '' 's/OWNER/your-github-name/g'      # macOS sed; on Linux drop the ''
grep -rn "OWNER" --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist .
```

The last command should print nothing except lines in this file that you choose to keep.

## 2. Refresh the demo output

The README pictures (`docs/img/demo.svg`, `docs/img/approval-page.png`) are made from a real run by `npm run assets` (the screenshot needs Chrome). The plain text block under the demo picture is real output from `npm run demo`. If any answer text changed since, run both again and replace the block:

```sh
npm run demo
```

## 3. Final checks

```sh
node --version                      # 20 or later
npm ci
npm run typecheck
npm run build
npm test
npm run smoke
npm pack --dry-run                  # check the file list: dist, presets, docs, llms.txt, AGENTS.md, README.md, CHANGELOG.md, LICENSE
grep -rn $'\xe2\x80\x94\|\xe2\x80\x93' README.md llms.txt AGENTS.md CHANGELOG.md docs launch examples   # em and en dashes, should print nothing
```

Try the package as a user would, from the tarball:

```sh
npm pack
cd "$(mktemp -d)"
npx -y /path/to/mcp-safewrite-0.1.0.tgz --help
```

Check that the README client section line about what was tested is still true.

## 4. Publish to npm

```sh
npm login
npm publish --access public
npm view mcp-safewrite version     # should print 0.1.0
npx -y mcp-safewrite --help
```

## 5. Create the GitHub repo and push

```sh
gh repo create OWNER/mcp-safewrite --public --source . --description "$(sed -n '4p' launch/repo-description.md | tr -d '`')"
git push -u origin main
gh repo edit OWNER/mcp-safewrite --add-topic mcp,model-context-protocol,mcp-server,mcp-proxy,idempotency,idempotency-key,dry-run,undo,human-in-the-loop,approval,audit-log,ai-agents,agent-safety,claude-code,typescript
```

Check the description against `launch/repo-description.md`. If the `sed` line picks the wrong line, paste the description by hand.

Check that the CI workflow in `.github/workflows/ci.yml` passes on the first push.

## 6. Tag the release

```sh
git tag -a v0.1.0 -m "0.1.0"
git push origin v0.1.0
gh release create v0.1.0 --title "0.1.0" --notes-file <(sed -n '/## \[0.1.0\]/,/^\[0.1.0\]/p' CHANGELOG.md)
```

## 7. Official MCP Registry

See `launch/registries.md`. In short:

```sh
cp launch/server.json server.json
mcp-publisher login github
mcp-publisher publish
rm server.json
```

## 8. Other directories and posts

- Listing texts are in `launch/registries.md`.
- `launch/show-hn.md`, `launch/x-thread.md`, `launch/mcp-community.md` are drafts. Read them against the final README before posting.
