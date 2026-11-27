#!/bin/zsh
# 把文件传到分享平台。上传凭证先用分享平台的 request_upload_token 拿。
#
#   scripts/share-upload.sh <文件> <上传凭证> <slug> <single|bundle> <标题> [描述]
#   bundle 传 zip；single 传单个 html / md。访问级别固定 tenant_internal（团队内有链接可看）。
# 上传地址读 config.env 的 SHARE_UPLOAD_URL（例如 https://share.example.com/api/pages），接口按你用的分享平台改。
# 把这个脚本加进 Claude 的白名单，对话里改完稿子上传就不用每次点允许；别的 curl 照常要确认。
set -euo pipefail
FILE=${1:?文件}; TOKEN=${2:?上传凭证}; SLUG=${3:?slug}; KIND=${4:?single 或 bundle}; TITLE=${5:?标题}; DESC=${6:-}
CFG="$(cd "$(dirname "$0")/.." && pwd)/config.env"
[[ -z ${SHARE_UPLOAD_URL:-} && -f $CFG ]] && SHARE_UPLOAD_URL="$(set -a; source "$CFG"; echo "${SHARE_UPLOAD_URL:-}")"
[[ -n ${SHARE_UPLOAD_URL:-} ]] || { echo "缺少 SHARE_UPLOAD_URL（见 config.example.env）" >&2; exit 1; }
[[ $KIND == single || $KIND == bundle ]] || { echo "第 4 个参数只能是 single 或 bundle" >&2; exit 1; }
[[ -f $FILE ]] || { echo "找不到文件 $FILE" >&2; exit 1; }
OUT=$(mktemp)
CODE=$(command curl -sS -o "$OUT" -w "%{http_code}" -X POST \
  -F "file=@$FILE" -F "kind=$KIND" -F "slug=$SLUG" -F "title=$TITLE" \
  -F "access_level=tenant_internal" ${DESC:+-F "description=$DESC"} \
  -H "Authorization: Bearer $TOKEN" "$SHARE_UPLOAD_URL")
URL=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1])).get('url',''))" "$OUT" 2>/dev/null || true)
rm -f "$OUT"
[[ $CODE == 2* ]] || { echo "上传失败：HTTP $CODE" >&2; exit 1; }
echo "${URL:-已上传（slug=$SLUG）}"
