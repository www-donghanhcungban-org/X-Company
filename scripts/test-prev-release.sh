#!/usr/bin/env bash
# OPS-DEPLOY-003: code bản phát hành trước (N−1) phải chạy được trên schema của nhánh hiện tại (N) — migration chỉ được
# "expand" trong cùng deploy; "contract" (drop/rename) chờ bản sau khi code cũ không còn chạy.
# Cách kiểm: checkout tag bản phát hành gần nhất (`.release-please-manifest.json` → `v<phiên bản>`) vào worktree tạm,
# THAY thư mục migrations/ của nó bằng migrations/ của HEAD (schema N), rồi chạy test DB + HTTP của chính bản đó.
# Test unit không chạm schema nên bỏ qua. Migration cũ phải giữ nguyên byte (append-only) — kiểm trước khi chạy.
# Dùng: scripts/test-prev-release.sh [tag]   (CI: job `test`; cần lịch sử đủ để có tag — checkout fetch-depth: 0)
set -euo pipefail
export TZ=UTC LANG=C.UTF-8

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

RESOLVE_ONLY=0
if [ "${1:-}" = "--resolve-only" ]; then RESOLVE_ONLY=1; shift; fi # in tag N−1 rồi thoát (test)
TAG="${1:-}"

# Phiên bản gốc "." trong manifest ở một commit (rỗng nếu không đọc được). `|| true`: commit không có manifest thì `git show`
# lỗi, và pipefail + set -e sẽ thoát im lặng ngay ở phép gán, trước thông báo lỗi bên dưới (AUD-CI-007).
manifest_version() {
  { git show "$1:.release-please-manifest.json" 2>/dev/null || true; } |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s)["."]||"")}catch{}})'
}
tag_commit() { git rev-parse -q --verify "refs/tags/$1^{commit}" 2>/dev/null || true; }

if [ -z "$TAG" ]; then
  VERSION="$(manifest_version HEAD)"
  if [ -z "$VERSION" ]; then
    echo "[n-1] ✗ .release-please-manifest.json không có phiên bản gốc \".\"" >&2
    exit 2
  fi
  TAG="v$VERSION"
  # Release PR nâng manifest trước khi có tag (tag tạo sau merge); commit phát hành trên main có tag trỏ CHÍNH nó
  # (N trên N); giữa lúc merge Release PR và lúc có tag, main có thể đã thêm commit (AUD-CI-008). Mọi ca: bản trước =
  # phiên bản KHÁC gần nhất của manifest theo nhánh cha thứ nhất (nhánh đích / lịch sử main). Bản đó thiếu tag thì đỏ
  # bên dưới — không nhảy lùi về bản xa hơn.
  head_commit="$(git rev-parse HEAD)"
  if [ "$(tag_commit "$TAG")" = "" ] || [ "$(tag_commit "$TAG")" = "$head_commit" ]; then
    while IFS= read -r c; do
      PREV_VERSION="$(manifest_version "$c")"
      if [ -n "$PREV_VERSION" ] && [ "$PREV_VERSION" != "$VERSION" ]; then
        echo "[n-1] $TAG chưa phát hành hoặc là chính HEAD — dùng bản trước v$PREV_VERSION (manifest ở ${c:0:9})" >&2
        TAG="v$PREV_VERSION"
        break
      fi
    done < <(git log --first-parent --format=%H HEAD -- .release-please-manifest.json)
  fi
fi
if ! git rev-parse -q --verify "refs/tags/$TAG^{commit}" >/dev/null; then
  echo "[n-1] ✗ không có tag $TAG trong repo (checkout cần fetch-depth: 0 / git fetch --tags)" >&2
  exit 2
fi
if ! git merge-base --is-ancestor "$TAG" HEAD; then
  echo "[n-1] ✗ $TAG không phải tổ tiên của HEAD — không phải bản phát hành trước của nhánh này" >&2
  exit 2
fi
if [ "$(tag_commit "$TAG")" = "$(git rev-parse HEAD)" ]; then
  echo "[n-1] ✗ $TAG trỏ chính HEAD — không có bản trước để kiểm (N trên N)" >&2
  exit 2
fi
if [ "$RESOLVE_ONLY" = 1 ]; then
  echo "$TAG"
  exit 0
fi

# Append-only: mọi migration của bản trước còn nguyên ở cây làm việc (thứ thực sự được sao sang), cùng nội dung.
bad=0
while IFS= read -r f; do
  if [ ! -e "$f" ] || ! git diff --quiet "$TAG" -- "$f" 2>/dev/null; then
    echo "[n-1] ✗ migration đã phát hành bị sửa/xoá: $f" >&2
    bad=1
  fi
done < <(git ls-tree --name-only "$TAG" migrations/ | grep -E '\.sql$')
[ "$bad" = 0 ] || exit 1

WT="$(mktemp -d)"
cleanup() {
  git worktree remove --force "$WT/prev" >/dev/null 2>&1 || true
  rm -rf "$WT"
  git worktree prune >/dev/null 2>&1 || true
}
trap cleanup EXIT

git worktree add --detach --quiet "$WT/prev" "$TAG"
rm -rf "$WT/prev/migrations"
cp -R "$ROOT/migrations" "$WT/prev/migrations"
# Công cụ ghim hash (restic, OpenBao) đã cài ở HEAD: dùng chung, không tải lại.
if [ -d "$ROOT/.tools" ]; then ln -s "$ROOT/.tools" "$WT/prev/.tools"; fi
prev_count="$(git ls-tree --name-only "$TAG" migrations/ | grep -cE '\.sql$' || true)"
added=$(($(find "$ROOT/migrations" -maxdepth 1 -name '*.sql' | wc -l) - prev_count))
echo "[n-1] code $TAG ($(git rev-parse --short "$TAG")) trên schema HEAD ($(git rev-parse --short HEAD)): $added migration mới"

cd "$WT/prev"
npm ci --no-audit --no-fund --ignore-scripts >/dev/null
# KNOWN_FIXED (D-074): lỗi của CHÍNH bản N−1, đã sửa ở N, không liên quan schema — bản đã phát hành không sửa được.
# Chỉ bỏ qua khi mã của bản N−1 còn CHỮ KÝ của lỗi (dò theo nội dung, không theo commit — main merge squash) → tự hết
# hiệu lực khi bản phát hành kế không còn dòng lỗi, kể cả khi mã được tái cấu trúc sang tệp khác.
# SAME_VERSION (D-079): test kiểm tài liệu của CHÍNH bản đó khớp schema của CHÍNH bản đó (đếm cố định cột PII trong
# data-map) — HEAD đã chạy bản của nó trên cây HEAD; chạy bản N−1 trên schema HEAD chỉ đỏ mỗi khi HEAD thêm cột PII, không
# nói gì về tương thích rollback. Chữ ký = tên test (tự hết hiệu lực khi test đổi tên/bị bỏ).
# Mỗi mục: tên test (khớp --test-skip-pattern) | tệp | chuỗi chữ ký lỗi | lý do. Không thêm mục mà không có D-NNN.
skip_args=()
skipped=0
while IFS='|' read -r name file signature why; do
  [ -n "$name" ] || continue
  if [ -f "$file" ] && grep -qF -- "$signature" "$file"; then
    echo "[n-1] ⚠ bỏ qua \"$name\" của $TAG — $why" >&2
    # Hiện trên trang checks của PR (không chỉ stderr): test bị lọc không tính vào `skipped` của node --test.
    if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::warning title=N−1 bỏ qua có lý do (D-074/D-079)::bỏ qua \"$name\" của $TAG — $why"; fi
    skip_args+=(--test-skip-pattern "$name")
    skipped=$((skipped + 1))
  fi
done <<'EOF'
giữ N bản gần nhất|scripts/backup.sh|+%Y%m%dT%H%M%S%3NZ|backup.sh cũ đặt tên bằng `date %3N`, không đơn điệu với uutils (Ubuntu 26.04); sửa ở PR #99 (D-074)
COMMENT PII khớp hai chiều với data-map.yaml|tests/db/encryption.test.ts|COMMENT PII khớp hai chiều với data-map.yaml|SAME_VERSION: data-map của bản cũ đếm cố định cột PII, schema HEAD có cột PII mới; HEAD chạy kiểm này trên cây của nó (D-079)
CASCADE chỉ trong allowlist|tests/db/reliability.test.ts|40.000 bút toán phép (sau ANALYZE)|SAME_VERSION: v0.3.0 đối chiếu đúng danh sách khoá CASCADE của nó, schema HEAD có khoá CASCADE mới đã duyệt; HEAD chạy kiểm này trên cây của nó. Chữ ký là một dòng chỉ v0.3.0 có, nên hết hiệu lực ở bản phát hành kế (D-087)
EOF
# Chạy bằng with-test-db.sh của HEAD (có DATABASE_URL thì dùng thẳng, không thì dựng cụm tạm).
"$ROOT/scripts/with-test-db.sh" node --import tsx --test --test-concurrency=1 "${skip_args[@]}" \
  "tests/db/**/*.test.ts" "tests/http/**/*.test.ts"
echo "[n-1] ✓ test DB + HTTP của $TAG xanh trên schema HEAD (bỏ qua $skipped test có lý do: KNOWN_FIXED/SAME_VERSION)"
