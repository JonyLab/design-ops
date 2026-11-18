#!/bin/zsh
# 把设计系统仓库 playground 里的原型打成能放到分享平台上直接点的静态 demo（文件夹 + zip）。
#
#   scripts/build-share-demo.sh <worktree> <原型路由> <输出目录>
#   例：scripts/build-share-demo.sh ~/Projects/design-system-draft-test-draft /prototypes/points-admin /tmp/demo
#
# 做的事：
#   1. 临时只留这一个原型（其他页面路由挪走、导航只留它、首页跳到它），路由改成 # 路由（分享平台子路径下没有 SPA 回退），
#      资源用相对路径（PUBLIC_PATH=./）打包，打完全部还原，不改分支；
#   2. 去掉外部链接（分享平台打包上传只允许相对地址）；
#   3. 在 index.html 最前面加一段脚本：沙箱里读不了 localStorage / cookie 时换成内存版，打开时直接落到这次的原型路由；
#   4. 输出 <输出目录>/ 和 <输出目录>.zip。
# 上传：分享平台 request_upload_token（kind=bundle）+ curl。分享地址用页面地址加 /frame（分享平台套壳页显示不了这类网页应用）。
set -euo pipefail
WT=${1:?worktree}; ROUTE=${2:?原型路由，如 /prototypes/xxx}; OUT=${3:?输出目录}
ROUTER="$WT/packages/shell/src/runtime/router.ts"
[[ -f $ROUTER ]] || { echo "找不到 $ROUTER" >&2; exit 1; }

PG="$WT/apps/playground/src"
# 上次打包被打断（比如中途丢了读 Documents 的权限）留下的临时改动：只有带打包标记的才还原，别的改动不碰
if grep -q "分享 demo 临时" "$PG/shell-nav.ts" 2>/dev/null; then
  echo "发现上次打包没还原的临时改动，先还原" >&2
  git -C "$WT" checkout -- apps/playground/src/shell-nav.ts apps/playground/src/routes/_shell/index.tsx packages/shell/src/runtime/router.ts
fi
SLUG=${ROUTE##*/}
KEEP="prototypes/$SLUG"   # 只保留这个原型（含它的子路由）
STASH=$(mktemp -d "${OUT%/*}/.share-stash.XXXX")
restore() {
  # 还原所有临时改动：路由文件、导航、首页跳转、生成的 routeTree
  [[ -d $STASH/routes ]] && (cd "$STASH/routes" && find . -type f | while read -r f; do mkdir -p "$PG/routes/_shell/${f%/*}"; mv -f "$f" "$PG/routes/_shell/$f"; done)
  for f in router.ts shell-nav.ts index.tsx routeTree.gen.ts; do [[ -f $STASH/$f ]] || continue; case $f in
    router.ts) mv -f "$STASH/$f" "$ROUTER" ;; shell-nav.ts) mv -f "$STASH/$f" "$PG/shell-nav.ts" ;;
    index.tsx) mv -f "$STASH/$f" "$PG/routes/_shell/index.tsx" ;; routeTree.gen.ts) mv -f "$STASH/$f" "$PG/routeTree.gen.ts" ;; esac; done
  rm -rf "$STASH"
}
trap restore EXIT
cp "$ROUTER" "$STASH/router.ts"; cp "$PG/shell-nav.ts" "$STASH/shell-nav.ts"; cp "$PG/routes/_shell/index.tsx" "$STASH/index.tsx"
[[ -f $PG/routeTree.gen.ts ]] && cp "$PG/routeTree.gen.ts" "$STASH/routeTree.gen.ts"
ls "$PG/routes/_shell/$KEEP"* >/dev/null 2>&1 || { echo "找不到原型路由文件 routes/_shell/$KEEP*" >&2; exit 1; }

# 1. 其他页面的路由文件挪走（index.tsx、$.tsx 和这个原型保留）
mkdir -p "$STASH/routes"
(cd "$PG/routes/_shell" && find . -type f | sed 's#^\./##' | while read -r f; do
  case $f in index.tsx|'$.tsx'|$KEEP|$KEEP.*|$KEEP/*) ;; *) mkdir -p "$STASH/routes/${f%/*}"; mv "$f" "$STASH/routes/$f" ;; esac
done)
# 2. 导航只留这个原型；3. 首页直接跳过去
python3 - "$PG/shell-nav.ts" "$PG/routes/_shell/index.tsx" "$ROUTE" <<'PY'
import re, sys
nav, idx, route = sys.argv[1:]
s = open(nav).read()
s = s.replace("export function useShellNav(", "function allShellNav(", 1)
s += f"""
// 分享 demo 临时：只留 {route}
export function useShellNav(): readonly ShellNavSection[] {{
  return allShellNav()
    .map((sec: any) => ({{ ...sec, items: sec.items.filter((i: any) => typeof i.to === "string" && i.to.startsWith("{route}")) }}))
    .filter((sec: any) => sec.items.length > 0)
}}
"""
open(nav, "w").write(s)
t = open(idx).read()
t = re.sub(r'redirect\(\{ to: "[^"]+" \}\)', 'redirect({ to: "' + route + '" as never })', t)
open(idx, "w").write(t)
PY
python3 - "$ROUTER" <<'EOF'
import re, sys
p = sys.argv[1]; s = open(p).read()
if "createHashHistory" not in s:
    s = s.replace('    defaultPreload: "intent",', '    history: createHashHistory(),\n    defaultPreload: "intent",', 1)
    s = re.sub(r'import \{([^}]*)\} from "@tanstack/react-router"', lambda m: "import {" + m.group(1) + ', createHashHistory } from "@tanstack/react-router"', s, count=1)
open(p, "w").write(s)
EOF

rm -rf "$OUT" "$OUT.zip"
( cd "$WT/apps/playground" && PUBLIC_PATH=./ "$WT/node_modules/.bin/vp" build --outDir "$OUT" >"$OUT.build.log" 2>&1 ) || { tail -20 "$OUT.build.log" >&2; exit 1; }

python3 - "$OUT/index.html" "$ROUTE" <<'EOF'
import re, sys
p, route = sys.argv[1], sys.argv[2]
s = open(p).read()
s = re.sub(r"<link[^>]*?https?://[^>]*?>", "", s, flags=re.S)
shim = """<script>
(function () {
  function mem() { var d = {}; return { getItem: function (k) { return k in d ? d[k] : null }, setItem: function (k, v) { d[k] = String(v) }, removeItem: function (k) { delete d[k] }, clear: function () { d = {} }, key: function (i) { return Object.keys(d)[i] || null }, get length() { return Object.keys(d).length } } }
  ["localStorage", "sessionStorage"].forEach(function (n) { try { window[n].getItem("x") } catch (e) { Object.defineProperty(window, n, { value: mem(), configurable: true }) } });
  try { document.cookie } catch (e) { Object.defineProperty(document, "cookie", { get: function () { return "" }, set: function () {}, configurable: true }) }
  if (!location.hash || location.hash === "#/" || location.hash === "#") location.hash = "ROUTE";
})();
</script>
""".replace("ROUTE", route)
s = s.replace("<head>", "<head>\n" + shim, 1)
open(p, "w").write(s)
EOF

BAD=$(find "$OUT" -type f | grep -viE '\.(html|css|js|mjs|json|map|svg|png|jpg|jpeg|gif|webp|avif|ico|woff2?|ttf|otf|txt|md|mp4|webm|pdf)$' || true)
[[ -z $BAD ]] || { echo "有分享平台不收的文件类型，已删除：$BAD" >&2; echo "$BAD" | xargs rm -f; }
N=$(find "$OUT" -type f | wc -l | tr -d ' ')
(( N <= 300 )) || { echo "文件 $N 个，超过分享平台上限 300" >&2; exit 1; }
( cd "$OUT" && zip -qr "$OUT.zip" . )
echo "{\"dir\": \"$OUT\", \"zip\": \"$OUT.zip\", \"files\": $N, \"route\": \"$ROUTE\"}"
