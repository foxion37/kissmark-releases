#!/bin/bash
# End-to-end check for kissmark-mcp memory tools (ADR 0028).
set -euo pipefail

cd "$(dirname "$0")"
swift build -c release
BIN="$(swift build -c release --show-bin-path)/kissmark-mcp"
[ -x "$BIN" ] || { echo "FAIL: binary not built"; exit 1; }

STORE="$(mktemp -d)"
trap 'rm -rf "$STORE" "$DOCS" "$STORE_EMPTY" "$STORE_V1" "$STORE_V5"' EXIT
DOCS="$(mktemp -d)"
STORE_EMPTY="$(mktemp -d)"
mkdir -p "$DOCS/p1" "$DOCS/p2"
printf '# 배포 노트\n배포 계획 문서입니다.\n' > "$DOCS/p1/배포노트.md"
printf '# Deploy Plan\nThis is the deploy plan for release 42.\n' > "$DOCS/p2/deploy-plan.md"
# Paths are NFC-normalized on both sides (contract), so the typed Hangul path matches.
KMD="$DOCS/p1/배포노트.md"

# Fixture memory.sqlite with the contract schema (project P1 = Korean doc, P2 = deploy plan;
# one agent open, one user open; P2 is newer).
/usr/bin/sqlite3 "$STORE/memory.sqlite" >/dev/null <<SQL
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS documents (
  path TEXT PRIMARY KEY, title TEXT NOT NULL,
  first_opened_at REAL NOT NULL, last_opened_at REAL NOT NULL,
  open_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS opens (
  id INTEGER PRIMARY KEY, path TEXT NOT NULL REFERENCES documents(path),
  opened_at REAL NOT NULL, opener TEXT NOT NULL CHECK (opener IN ('agent','user')),
  project TEXT, host TEXT, agent TEXT, session TEXT);
CREATE INDEX IF NOT EXISTS opens_path_time ON opens(path, opened_at DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS document_text USING fts5(path UNINDEXED, title, body, tokenize = 'trigram');
PRAGMA user_version = 1;
INSERT INTO documents VALUES ('$KMD', '배포노트', 1700000000, 1700000000, 1);
INSERT INTO documents VALUES ('$DOCS/p2/deploy-plan.md', 'deploy-plan', 1700001000, 1700001000, 1);
INSERT INTO opens (path, opened_at, opener, project, host, agent) VALUES
  ('$KMD', 1700000000, 'agent', '$DOCS/p1', 'claude-code', 'test-agent'),
  ('$DOCS/p2/deploy-plan.md', 1700001000, 'user', '$DOCS/p2', NULL, NULL);
INSERT INTO document_text VALUES
  ('$KMD', '배포노트', '배포 계획 문서입니다.'),
  ('$DOCS/p2/deploy-plan.md', 'deploy-plan', 'This is the deploy plan for release 42.');
CREATE TABLE IF NOT EXISTS review_points (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL REFERENCES documents(path),
  source TEXT NOT NULL CHECK (source IN ('agent', 'rule')),
  kind TEXT NOT NULL CHECK (kind IN ('agent', 'decision', 'warning', 'failure', 'next', 'task', 'changed')),
  heading TEXT, quote TEXT NOT NULL, note TEXT,
  created_at REAL NOT NULL, checked_at REAL, comment TEXT,
  host TEXT, agent TEXT, session TEXT);
CREATE INDEX IF NOT EXISTS review_points_path ON review_points(path, checked_at);
CREATE TABLE IF NOT EXISTS review_completions (
  path TEXT PRIMARY KEY REFERENCES documents(path),
  completed_at REAL NOT NULL, snapshot TEXT NOT NULL);
PRAGMA user_version = 2;
INSERT INTO review_points (path, source, kind, heading, quote, note, created_at, checked_at, comment, host, agent, session) VALUES
  ('$DOCS/p2/deploy-plan.md', 'agent', 'agent', NULL, 'First issue found.', 'check this', 1700000001, NULL, NULL, 'check-sh', 'check-agent', 's1'),
  ('$DOCS/p2/deploy-plan.md', 'agent', 'agent', NULL, 'Second issue found.', NULL, 1700000002, 1700000099, 'looks fine', 'check-sh', 'check-agent', 's1'),
  ('$DOCS/p2/deploy-plan.md', 'rule', 'warning', 'Warnings', 'Release 42 is risky.', NULL, 1700000003, NULL, NULL, NULL, NULL, NULL);
INSERT INTO review_completions VALUES ('$KMD', 1700000050, 'old snapshot');
SQL

# Round-1-only fixture: v1 schema, no review tables.
STORE_V1="$(mktemp -d)"
/usr/bin/sqlite3 "$STORE_V1/memory.sqlite" >/dev/null <<SQL
PRAGMA journal_mode = WAL;
CREATE TABLE documents (
  path TEXT PRIMARY KEY, title TEXT NOT NULL,
  first_opened_at REAL NOT NULL, last_opened_at REAL NOT NULL,
  open_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE opens (
  id INTEGER PRIMARY KEY, path TEXT NOT NULL REFERENCES documents(path),
  opened_at REAL NOT NULL, opener TEXT NOT NULL CHECK (opener IN ('agent','user')),
  project TEXT, host TEXT, agent TEXT, session TEXT);
INSERT INTO documents VALUES ('$DOCS/p2/deploy-plan.md', 'deploy-plan', 1700001000, 1700001000, 1);
PRAGMA user_version = 1;
SQL

# Current-schema fixture (v5): `checked_by` column with an individual check, a bulk check by
# 검토 완료, a pre-column check (NULL) and an unchecked point.
STORE_V5="$(mktemp -d)"
/usr/bin/sqlite3 "$STORE_V5/memory.sqlite" >/dev/null <<SQL
PRAGMA journal_mode = WAL;
CREATE TABLE review_points (
  id INTEGER PRIMARY KEY, path TEXT NOT NULL,
  source TEXT NOT NULL, kind TEXT NOT NULL, heading TEXT, quote TEXT NOT NULL, note TEXT,
  created_at REAL NOT NULL, checked_at REAL, comment TEXT,
  host TEXT, agent TEXT, session TEXT, checked_by TEXT);
CREATE TABLE review_completions (
  path TEXT PRIMARY KEY, completed_at REAL NOT NULL, snapshot TEXT NOT NULL);
PRAGMA user_version = 5;
INSERT INTO review_points (path, source, kind, quote, created_at, checked_at, checked_by) VALUES
  ('$DOCS/p2/deploy-plan.md', 'agent', 'agent', 'By person.', 1700000001, 1700000010, 'user'),
  ('$DOCS/p2/deploy-plan.md', 'rule', 'task', 'By completion.', 1700000002, 1700000050, 'completion'),
  ('$DOCS/p2/deploy-plan.md', 'rule', 'task', 'Before the column.', 1700000003, 1700000020, NULL),
  ('$DOCS/p2/deploy-plan.md', 'rule', 'task', 'Still open.', 1700000004, NULL, NULL);
INSERT INTO review_completions VALUES ('$DOCS/p2/deploy-plan.md', 1700000050, 'snapshot');
SQL

fail=0
check() { # check <name> <condition-result: 0 ok>
  if [ "$2" -eq 0 ]; then echo "ok: $1"; else echo "FAIL: $1"; fail=1; fi
}

# Drive the server with one stdio session; replies land in $OUT.
call() { # call <requests-file> [extra env]
  OUT="$(env KISSMARK_STORE_DIR="$STORE" KISSMARK_BUNDLE_ID="${BUNDLE:-com.singandmong.kissmark}" \
    "$BIN" < "$1")"
}

REQ="$(mktemp)"
trap 'rm -rf "$STORE" "$DOCS" "$STORE_EMPTY" "$STORE_V1" "$STORE_V5" "$REQ"' EXIT
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"check-sh"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"recent_documents","arguments":{}}}' \
  '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"recent_documents","arguments":{"project":"'"$DOCS"'/p1"}}}' \
  '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"recent_documents","arguments":{"limit":1}}}' \
  '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"search_documents","arguments":{"query":"배포"}}}' \
  '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"search_documents","arguments":{"query":"DEPLOY"}}}' \
  '{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"search_documents","arguments":{"query":""}}}' \
  > "$REQ"
call "$REQ"

# tools/list names 7 tools
LIST_LINE="$(printf '%s\n' "$OUT" | grep '"id":2')"
for tool in open_document recent_documents search_documents add_review_points review_status wait_for_review reply_to_comment; do
  printf '%s' "$LIST_LINE" | grep -q "\"name\":\"$tool\""; check "tools/list contains $tool" $?
done
COUNT="$(printf '%s' "$LIST_LINE" | tr ',' '\n' | grep -c '"name":"' || true)"
[ "$COUNT" -eq 7 ]; check "tools/list lists exactly 7 tools" $?

# recent_documents: newest first (deploy-plan before 배포노트)
RECENT="$(printf '%s\n' "$OUT" | grep '"id":3')"
# The tool text is an escaped JSON string; strip backslash-escapes before grepping.
CLEAN="$(printf '%s' "$RECENT" | sed 's/\\"/"/g')"
FIRST_IS_P2=$([ "$(printf '%s' "$CLEAN" | grep -o '"path":"[^"]*"' | head -1)" = "\"path\":\"$DOCS/p2/deploy-plan.md\"" ] && echo y || echo n)
check "recent_documents orders newest first" $([ "$FIRST_IS_P2" = y ] && echo 0 || echo 1)

# project filter: only p1
FILTERED="$(printf '%s\n' "$OUT" | grep '"id":4')"
check "recent_documents honours project filter" $(printf '%s' "$FILTERED" | grep -q '배포노트' && ! printf '%s' "$FILTERED" | grep -q 'deploy-plan' && echo 0 || echo 1)

# limit 1: single entry
LIMITED="$(printf '%s\n' "$OUT" | grep '"id":5')"
LIMITED_CLEAN="$(printf '%s' "$LIMITED" | sed 's/\\"/"/g')"
check "recent_documents honours limit" $([ "$(printf '%s' "$LIMITED_CLEAN" | grep -o '"path":"' | wc -l | tr -d ' ')" = 1 ] && echo 0 || echo 1)

# search 배포 (Korean, 2 syllables)
KOR="$(printf '%s\n' "$OUT" | grep '"id":6')"
check "search_documents finds 배포" $(printf '%s' "$KOR" | grep -q '배포노트' && printf '%s' "$KOR" | grep -q 'snippet' && echo 0 || echo 1)

# search DEPLOY (ASCII case-insensitive)
ASCII="$(printf '%s\n' "$OUT" | grep '"id":7')"
check "search_documents finds DEPLOY case-insensitively" $(printf '%s' "$ASCII" | grep -q 'deploy-plan' && echo 0 || echo 1)

# empty query is an error
EMPTY="$(printf '%s\n' "$OUT" | grep '"id":8')"
check "search_documents empty query is an error" $(printf '%s' "$EMPTY" | grep -q '"isError":true' && echo 0 || echo 1)

# empty store dir -> {"documents": []}
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"recent_documents","arguments":{}}}' > "$REQ"
OUT="$(KISSMARK_STORE_DIR="$STORE_EMPTY" "$BIN" < "$REQ")"
EMPTY_OUT="$(printf '%s\n' "$OUT" | grep '"id":2' | sed 's/\\"/"/g')"
check "missing memory.sqlite returns empty list" $(printf '%s' "$EMPTY_OUT" | grep -q '"documents":\[\]' && echo 0 || echo 1)

# a checkpointed WAL store without -wal/-shm (restored or copied) is still readable
/usr/bin/sqlite3 "$STORE/memory.sqlite" 'PRAGMA wal_checkpoint(TRUNCATE);' >/dev/null
rm -f "$STORE/memory.sqlite-wal" "$STORE/memory.sqlite-shm"
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search_documents","arguments":{"query":"배포"}}}' > "$REQ"
OUT="$(KISSMARK_STORE_DIR="$STORE" "$BIN" < "$REQ")"
check "store without -shm stays readable" $(printf '%s\n' "$OUT" | grep '"id":2' | grep -q '배포노트' && echo 0 || echo 1)

# open_document with missing bundle id: isError, queue cleaned up
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"check-sh"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"open_document","arguments":{"path":"'"$DOCS"'/p1/배포노트.md","project":"'"$DOCS"'/p1","agent":"check-agent","session":"s1"}}}' > "$REQ"
OUT="$(KISSMARK_STORE_DIR="$STORE" KISSMARK_BUNDLE_ID=com.example.missing "$BIN" < "$REQ")"
check "open_document missing bundle is error" $(printf '%s\n' "$OUT" | grep '"id":2' | grep -q '"isError":true' && echo 0 || echo 1)
QCOUNT="$(ls "$STORE/queue" 2>/dev/null | grep -c '\.json$' || true)"
check "failed open_document leaves no queue file" $([ "$QCOUNT" = 0 ] && echo 0 || echo 1)

# --- Round 2: review points ---

# review_status on the v2 fixture: 3 points in created_at order, checked/comment/agent present
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"check-sh"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"review_status","arguments":{"path":"'"$DOCS"'/p2/deploy-plan.md"}}}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"review_status","arguments":{"path":"'"$DOCS"'/p1/배포노트.md"}}}' > "$REQ"
OUT="$(KISSMARK_STORE_DIR="$STORE" "$BIN" < "$REQ")"
STATUS="$(printf '%s\n' "$OUT" | grep '"id":2' | sed 's/\\"/"/g')"
check "review_status returns 3 points" $([ "$(printf '%s' "$STATUS" | grep -o '"quote":"' | wc -l | tr -d ' ')" = 3 ] && echo 0 || echo 1)
check "review_status orders points by created_at" $([ "$(printf '%s' "$STATUS" | grep -o '"quote":"[^"]*"' | head -1)" = '"quote":"First issue found."' ] && echo 0 || echo 1)
check "review_status reports checked_at and comment" $(printf '%s' "$STATUS" | grep -q '"checked_at":"2' && printf '%s' "$STATUS" | grep -q '"comment":"looks fine"' && echo 0 || echo 1)
check "review_status reports agent" $(printf '%s' "$STATUS" | grep -q '"agent":"check-agent"' && echo 0 || echo 1)
check "review_status reports source" $(printf '%s' "$STATUS" | grep -q '"source":"rule"' && printf '%s' "$STATUS" | grep -q '"source":"agent"' && echo 0 || echo 1)
COMPLETED="$(printf '%s\n' "$OUT" | grep '"id":3' | sed 's/\\"/"/g')"
check "review_status reports completed_at" $(printf '%s' "$COMPLETED" | grep -q '"completed_at":"2' && echo 0 || echo 1)

# checked_by: "user" for an individual check, "completion" for a bulk check, null while unchecked;
# a pre-column store (the v2 fixture) and a NULL check read as "user".
check "review_status on an old store reports checks as user and unchecked as null" $(printf '%s' "$STATUS" | grep -q '"checked_by":"user"' && printf '%s' "$STATUS" | grep -q '"checked_by":null' && ! printf '%s' "$STATUS" | grep -q '"checked_by":"completion"' && echo 0 || echo 1)
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"review_status","arguments":{"path":"'"$DOCS"'/p2/deploy-plan.md"}}}' > "$REQ"
OUT="$(KISSMARK_STORE_DIR="$STORE_V5" "$BIN" < "$REQ")"
STATUS5="$(printf '%s\n' "$OUT" | grep '"id":2' | sed 's/\\"/"/g')"
check "review_status separates user, completion, and unchecked points" $([ "$(printf '%s' "$STATUS5" | grep -o '"checked_by":[^,}]*' | paste -sd, -)" = '"checked_by":"user","checked_by":"completion","checked_by":"user","checked_by":null' ] && echo 0 || echo 1)

# review_status on a round-1-only store and on an empty store: no points, completed_at null
for CASE in "v1:$STORE_V1" "empty:$STORE_EMPTY"; do
  NAME="${CASE%%:*}"; DIR="${CASE#*:}"
  printf '%s\n' \
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
    '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"review_status","arguments":{"path":"'"$DOCS"'/p2/deploy-plan.md"}}}' > "$REQ"
  OUT="$(KISSMARK_STORE_DIR="$DIR" "$BIN" < "$REQ")"
  NOPOINTS="$(printf '%s\n' "$OUT" | grep '"id":2' | sed 's/\\"/"/g')"
  check "review_status on $NAME store returns no points" $(printf '%s' "$NOPOINTS" | grep -q '"points":\[\]' && printf '%s' "$NOPOINTS" | grep -q '"completed_at":null' && echo 0 || echo 1)
done

# invalid points are tool errors (open_document: empty quote; add_review_points: 21 points)
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"open_document","arguments":{"path":"'"$DOCS"'/p2/deploy-plan.md","points":[{"quote":""}]}}}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"add_review_points","arguments":{"path":"'"$DOCS"'/p2/deploy-plan.md","points":['"$(for i in $(seq 21); do printf '{"quote":"p%d"}\n' "$i"; done | paste -sd, -)"']}}}' > "$REQ"
OUT="$(KISSMARK_BUNDLE_ID=com.example.missing KISSMARK_STORE_DIR="$STORE" "$BIN" < "$REQ")"
check "open_document empty quote is an error" $(printf '%s\n' "$OUT" | grep '"id":2' | grep -q '"isError":true' && echo 0 || echo 1)
check "add_review_points 21 points is an error" $(printf '%s\n' "$OUT" | grep '"id":3' | grep -q '"isError":true' && echo 0 || echo 1)

# add_review_points with a missing bundle id: isError, no queue file left behind
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"check-sh"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"add_review_points","arguments":{"path":"'"$DOCS"'/p2/deploy-plan.md","agent":"check-agent","points":[{"quote":"First issue found.","note":"check"}]}}}' > "$REQ"
OUT="$(KISSMARK_STORE_DIR="$STORE" KISSMARK_BUNDLE_ID=com.example.missing "$BIN" < "$REQ")"
check "add_review_points missing bundle is error" $(printf '%s\n' "$OUT" | grep '"id":2' | grep -q '"isError":true' && echo 0 || echo 1)
QCOUNT="$(ls "$STORE/queue" 2>/dev/null | grep -c '\.json$' || true)"
check "failed add_review_points leaves no queue file" $([ "$QCOUNT" = 0 ] && echo 0 || echo 1)

# wait_for_review: runs off the reading thread (a ping is answered first), times out with event
# "timeout", and returns as soon as the person presses 검토 완료 or (any_change) checks a point.
# EOF stops a wait without a reply, so stdin stays open (`sleep`) for as long as each case needs.
STORE_WAIT="$(mktemp -d)"
cp "$STORE_V5/memory.sqlite" "$STORE_WAIT/memory.sqlite"
WAIT_PATH="$DOCS/p2/deploy-plan.md"
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"wait_for_review","arguments":{"path":"'"$WAIT_PATH"'","timeout_seconds":1}}}' \
  '{"jsonrpc":"2.0","id":3,"method":"ping"}' \
  '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"wait_for_review","arguments":{"path":"'"$WAIT_PATH"'","until":"soon"}}}' > "$REQ"
OUT="$({ cat "$REQ"; sleep 3; } | KISSMARK_STORE_DIR="$STORE_WAIT" "$BIN")"
WAIT="$(printf '%s\n' "$OUT" | grep '"id":2' | sed 's/\\"/"/g')"
check "wait_for_review with no activity returns event timeout" $(printf '%s' "$WAIT" | grep -q '"event":"timeout"' && printf '%s' "$WAIT" | grep -q '"quote":"Still open."' && echo 0 || echo 1)
PING_LINE="$(printf '%s\n' "$OUT" | grep -n '"id":3' | cut -d: -f1)"
WAIT_LINE="$(printf '%s\n' "$OUT" | grep -n '"id":2' | cut -d: -f1)"
check "ping is answered while a review wait runs" $([ "${PING_LINE:-99}" -lt "${WAIT_LINE:-0}" ] && echo 0 || echo 1)
check "wait_for_review rejects an unknown until" $(printf '%s\n' "$OUT" | grep '"id":4' | grep -q '"isError":true' && echo 0 || echo 1)

printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"wait_for_review","arguments":{"path":"'"$WAIT_PATH"'","timeout_seconds":30}}}' > "$REQ"
( sleep 2; /usr/bin/sqlite3 "$STORE_WAIT/memory.sqlite" "UPDATE review_completions SET completed_at = 1700009999" ) &
# The wait (30 s) outlives stdin (8 s): only a reply to the completion can land.
OUT="$({ cat "$REQ"; sleep 8; } | KISSMARK_STORE_DIR="$STORE_WAIT" "$BIN")"
wait
WAIT="$(printf '%s\n' "$OUT" | grep '"id":2' | sed 's/\\"/"/g')"
check "wait_for_review returns event completed after 검토 완료" $(printf '%s' "$WAIT" | grep -q '"event":"completed"' && echo 0 || echo 1)

printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"wait_for_review","arguments":{"path":"'"$WAIT_PATH"'","timeout_seconds":30}}}' > "$REQ"
OUT="$({ cat "$REQ"; sleep 2; } | KISSMARK_STORE_DIR="$STORE_WAIT" "$BIN")"
check "EOF stops a pending wait without a reply" $(! printf '%s\n' "$OUT" | grep -q '"id":2' && echo 0 || echo 1)

printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"wait_for_review","arguments":{"path":"'"$WAIT_PATH"'","until":"any_change","timeout_seconds":30}}}' > "$REQ"
( sleep 2; /usr/bin/sqlite3 "$STORE_WAIT/memory.sqlite" "UPDATE review_points SET checked_at = 1700010000, checked_by = 'user', comment = 'ok' WHERE quote = 'Still open.'" ) &
OUT="$({ cat "$REQ"; sleep 8; } | KISSMARK_STORE_DIR="$STORE_WAIT" "$BIN")"
wait
WAIT="$(printf '%s\n' "$OUT" | grep '"id":2' | sed 's/\\"/"/g')"
check "wait_for_review any_change returns event changed when a point is checked" $(printf '%s' "$WAIT" | grep -q '"event":"changed"' && echo 0 || echo 1)

# The marker of a wait: gone after a completed, changed or cut-off wait, kept (dated ahead) after a timeout.
markers() { find "$STORE_WAIT/waits" -type f 2>/dev/null | wc -l | tr -d ' '; }
rm -rf "$STORE_WAIT/waits"
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"wait_for_review","arguments":{"path":"'"$WAIT_PATH"'","timeout_seconds":30}}}' > "$REQ"
{ cat "$REQ"; sleep 3; } | KISSMARK_STORE_DIR="$STORE_WAIT" "$BIN" > /dev/null &
sleep 2
check "a running wait has a marker" $([ "$(markers)" = 1 ] && echo 0 || echo 1)
wait
check "EOF removes the marker" $([ "$(markers)" = 0 ] && echo 0 || echo 1)
sed -i '' 's/"timeout_seconds":30/"timeout_seconds":1/' "$REQ"
{ cat "$REQ"; sleep 3; } | KISSMARK_STORE_DIR="$STORE_WAIT" "$BIN" > /dev/null
check "a timed-out wait keeps its marker, dated ahead" $([ -n "$(find "$STORE_WAIT/waits" -type f -newermt "+10 seconds")" ] && echo 0 || echo 1)
rm -rf "$STORE_WAIT"

# --- reply_to_comment ---
# Fixture: 1 commented agent point, 2 uncommented rule point, 3 a point the person added (no
# comment); fractional creation times, no replies folder and an untouched queue folder.
STORE_REPLY="$(mktemp -d)"
cp "$STORE_V5/memory.sqlite" "$STORE_REPLY/memory.sqlite"
/usr/bin/sqlite3 "$STORE_REPLY/memory.sqlite" <<SQL
DELETE FROM review_points;
INSERT INTO review_points (id, path, source, kind, quote, created_at, checked_at, comment) VALUES
  (1, '$WAIT_PATH', 'agent', 'agent', 'Commented.', 1700000001.123456, 1700000010, 'why?'),
  (2, '$WAIT_PATH', 'rule', 'task', 'No comment.', 1700000002.5, NULL, NULL),
  (3, '$WAIT_PATH', 'user', 'user', 'Added.', 1700000003.75, 1700000003.75, NULL);
SQL
mkdir "$STORE_REPLY/queue"
printf 'keep' > "$STORE_REPLY/queue/other.txt"
# The key is computed here on its own, so a change of the hash in the helper fails.
REPLY_KEY="$(printf '%s' "$WAIT_PATH" | /usr/bin/perl -e 'use bigint; local $/; my $h = 0xcbf29ce484222325; for (unpack("C*", <STDIN>)) { $h = (($h ^ $_) * 0x100000001b3) % 18446744073709551616 } my $s = $h->as_hex; $s =~ s/^0x//; printf "%016s", $s')"
REPLIES="$STORE_REPLY/replies/$REPLY_KEY"
reply_count() { find "$STORE_REPLY/replies" -type f 2>/dev/null | wc -l | tr -d ' '; }
reply_session() { # reply_session <tools/call params>...: one session, ids from 1; replies land in $OUT
  local id=0 params
  : > "$REQ"
  for params in "$@"; do
    id=$((id + 1))
    printf '{"jsonrpc":"2.0","id":%d,"method":"tools/call","params":%s}\n' "$id" "$params" >> "$REQ"
  done
  OUT="$(KISSMARK_STORE_DIR="$STORE_REPLY" KISSMARK_BUNDLE_ID=com.example.missing "$BIN" < "$REQ")"
}
reply_call() { # reply_call <arguments after path>
  printf '{"name":"reply_to_comment","arguments":{"path":"%s",%s}}' "$WAIT_PATH" "$1"
}
STATUS_CALL='{"name":"review_status","arguments":{"path":"'"$WAIT_PATH"'"}}'
report() { # report <id> <jq filter>: the filter over the tool text of that reply
  printf '%s\n' "$OUT" | /usr/bin/jq -r "select(.id == $1) | .result.content[0].text | fromjson | $2"
}
is_error() { printf '%s\n' "$OUT" | /usr/bin/jq -e "select(.id == $1) | .result.isError" >/dev/null; }

FIXED='"point_id":1,"body":"  Fixed it.  ","agent":" check\u0007-agent ","resolved":true'
reply_session "$STATUS_CALL" "$(reply_call "$FIXED")" "$STATUS_CALL" "$(reply_call "$FIXED")"
check "review_status before any reply" $([ "$(report 1 '[.unresolved_comments, .points[0].resolved, (.points[0].replies | length)] | @csv')" = '2,false,0' ] && echo 0 || echo 1)
check "reply_to_comment reports Reply saved." $([ "$(printf '%s\n' "$OUT" | /usr/bin/jq -r 'select(.id == 2 or .id == 4) | .result.content[0].text' | paste -sd, -)" = 'Reply saved.,Reply saved.' ] && echo 0 || echo 1)
check "review_status shows the reply" $([ "$(report 3 '.points[0].replies[0] | [.author, .agent, .body, .resolved] | @csv')" = '"agent","check-agent","Fixed it.",true' ] && echo 0 || echo 1)
check "reply created_at is ISO" $(report 3 '.points[0].replies[0].created_at' | grep -Eq '^2[0-9]{3}-[0-9-]+T[0-9:]+Z$' && echo 0 || echo 1)
check "review_status reports resolved and unresolved_comments" $([ "$(report 3 '[.unresolved_comments, .points[0].resolved, .points[1].resolved] | @csv')" = '1,true,false' ] && echo 0 || echo 1)
check "a repeated reply adds no file" $([ "$(reply_count)" = 1 ] && [ "$(ls "$REPLIES"/*.json | wc -l | tr -d ' ')" = 1 ] && echo 0 || echo 1)

LONG="$(printf 'a%.0s' $(seq 2001))"
reply_session "$(reply_call '"point_id":99,"body":"x"')" "$(reply_call '"point_id":2,"body":"x"')" \
  "$(reply_call '"point_id":1,"body":" \n "')" "$(reply_call '"point_id":1,"body":"'"$LONG"'"')" \
  "$(reply_call '"point_id":1,"body":"x","resolved":1')" "$(reply_call '"point_id":true,"body":"x"')"
N=0
for CASE in "an unknown id" "an uncommented rule point" "an empty body" "2001 characters" "a non-boolean resolved" "a boolean point_id"; do
  N=$((N + 1))
  check "reply_to_comment rejects $CASE" $(is_error $N && echo 0 || echo 1)
done
check "rejected replies add no file" $([ "$(reply_count)" = 1 ] && echo 0 || echo 1)

# Entries that must be skipped: another creation time (a reused id), corrupt, another version,
# another path, a temporary file. A user entry with a null body reopens the comment.
entry() { # entry <file> <point_created_at> <author> <resolved> [version] [path]
  printf '{"version":%s,"path":"%s","point":1,"point_created_at":%s,"author":"%s","agent":null,"body":null,"resolved":%s,"created_at":4000000000.5}' \
    "${5:-1}" "${6:-$WAIT_PATH}" "$2" "$3" "$4" > "$REPLIES/$1"
}
entry 1-reused.json 1700000001.125 user false
printf '{"version":1,' > "$REPLIES/2-corrupt.json"
entry 3-version.json 1700000001.123456 user false 2
entry 4-path.json 1700000001.123456 user false 1 /elsewhere.md
entry 5-temporary.json.tmp 1700000001.123456 user false
reply_session "$STATUS_CALL"
check "foreign and corrupt entries are skipped" $([ "$(report 1 '[.unresolved_comments, .points[0].resolved, (.points[0].replies | length)] | @csv')" = '1,true,1' ] && echo 0 || echo 1)
entry 6-user.json 1700000001.12346 user false
reply_session "$STATUS_CALL"
check "a user entry with a null body reopens the comment" $([ "$(report 1 '[.unresolved_comments, .points[0].resolved, .points[0].replies[1].author, .points[0].replies[1].body] | @csv')" = '2,false,"user",' ] && echo 0 || echo 1)
# That entry is dated 2096: a later answer must still count as the newest.
reply_session "$(reply_call '"point_id":1,"body":"Fixed again.","resolved":true')" "$STATUS_CALL"
check "a new reply sorts after an entry from the future" $([ "$(report 2 '[.points[0].resolved, .points[0].replies[-1].body] | @csv')" = 'true,"Fixed again."' ] && echo 0 || echo 1)
rm "$REPLIES/6-user.json"
# Changing the comment opens it again; the reply stays.
/usr/bin/sqlite3 "$STORE_REPLY/memory.sqlite" "CREATE TABLE kept AS SELECT comment FROM review_points WHERE id = 1; UPDATE review_points SET comment = 'Still wrong.' WHERE id = 1"
reply_session "$STATUS_CALL"
check "a changed comment is no longer resolved" $([ "$(report 1 '[.unresolved_comments, .points[0].resolved, (.points[0].replies | length)] | @csv')" = '2,false,2' ] && echo 0 || echo 1)
/usr/bin/sqlite3 "$STORE_REPLY/memory.sqlite" "UPDATE review_points SET comment = (SELECT comment FROM kept) WHERE id = 1; DROP TABLE kept"
# A time no file name can hold is an error, not a crash.
entry 7-far.json 1700000001.123456 user false
sed -i '' 's/4000000000\.5/1e300/' "$REPLIES/7-far.json"
reply_session "$(reply_call '"point_id":1,"body":"Again."')" "$STATUS_CALL"
check "an unusable entry time is an error, not a crash" $(is_error 1 && printf '%s\n' "$OUT" | grep -q '"id":2' && echo 0 || echo 1)
rm "$REPLIES/7-far.json"

# 50 entries at most
for N in $(seq 49); do entry "cap-$N.json" 1700000001.123456 agent null; done
reply_session "$(reply_call '"point_id":1,"body":"one more"')"
check "reply_to_comment rejects a 51st entry" $(is_error 1 && echo 0 || echo 1)
rm "$REPLIES"/cap-*.json

# any_change: an agent reply (sent in the same session) does not end the wait, a user entry does.
wait_call() { # wait_call <timeout>
  printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"wait_for_review","arguments":{"path":"'"$WAIT_PATH"'","until":"any_change","timeout_seconds":'"$1"'}}}'
}
OUT="$({ wait_call 4; sleep 1.5; printf '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":%s}\n' "$(reply_call '"point_id":3,"body":"Noted."')"; sleep 4; } | KISSMARK_STORE_DIR="$STORE_REPLY" "$BIN")"
check "an agent reply does not wake any_change" $([ "$(report 1 '[.event, .points[2].replies[0].body] | @csv')" = '"timeout","Noted."' ] && echo 0 || echo 1)
( sleep 2; entry 7-user.json 1700000001.123456 user false ) &
OUT="$({ wait_call 30; sleep 5; } | KISSMARK_STORE_DIR="$STORE_REPLY" "$BIN")"
wait
check "a user entry wakes any_change" $([ "$(report 1 .event)" = changed ] && echo 0 || echo 1)

check "replies leave the queue folder untouched" $([ "$(ls -A "$STORE_REPLY/queue")" = other.txt ] && [ "$(cat "$STORE_REPLY/queue/other.txt")" = keep ] && echo 0 || echo 1)
rm -rf "$STORE_REPLY"

exit $fail
