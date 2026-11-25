#!/usr/bin/env bash
#
# End-to-end smoke test of the whole print flow against a LOCAL API:
#
#   session → upload → job → pay (mock) → enroll a printer → poll → print → completed
#
# It is the quickest way to see that API + database + storage are all working, and a
# readable tour of the protocol (every request is echoed). Needs: bash, curl, python3.
#
#   npm run dev                      # in another terminal
#   scripts/qa/smoke-flow.sh
#
# Settings (all optional):
#   API                    default http://localhost:3000/api/v1
#   KIOSK                  QR point code to use; default M001 (created by init-db.sql)
#   FILE                   document to upload; default postman/fixtures/test-image.png
#   PRINTER_PROVISIONING_TOKEN   must equal the API's; read from .env when unset
#   PSQL                   command that runs SQL on the database and prints bare values;
#                          default: docker exec -i mprnt-postgres psql -U mprnt_user -d mprnt -At
#
# Requires mock payments (RAZORPAY_KEY_ID must not start with "rzp_" — the .env.example default).
# Refuses to run against anything but localhost: it creates a sale and a printer every run.

set -euo pipefail

cd "$(dirname "$0")/../.."

API="${API:-http://localhost:3000/api/v1}"
KIOSK="${KIOSK:-M001}"
FILE="${FILE:-postman/fixtures/test-image.png}"
PSQL="${PSQL:-docker exec -i mprnt-postgres psql -U mprnt_user -d mprnt -At}"

case "$API" in
  http://localhost:*|http://127.0.0.1:*) ;;
  *) echo "Refusing to run against $API — this script creates real sales and printers. Use a local API." >&2; exit 1 ;;
esac

TOKEN_FOR_ENROLL="${PRINTER_PROVISIONING_TOKEN:-}"
if [ -z "$TOKEN_FOR_ENROLL" ] && [ -f .env ]; then
  TOKEN_FOR_ENROLL="$(grep -E '^PRINTER_PROVISIONING_TOKEN=' .env | head -1 | cut -d= -f2- || true)"
fi
if [ -z "$TOKEN_FOR_ENROLL" ]; then
  echo "PRINTER_PROVISIONING_TOKEN is empty. Put any value in .env (e.g. PRINTER_PROVISIONING_TOKEN=local-dev-token) and restart the API." >&2
  exit 1
fi

step() { printf '\n\033[1m▶ %s\033[0m\n' "$*"; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1], {'d': d}))" "$1"; }
show() { python3 -c "import sys,json; print(json.dumps(json.load(sys.stdin), indent=2)[:${1:-700}])"; }
jq_post() { curl -sS -X POST "$@"; }

step "0. Is the API up, and does it see the database?"
curl -sS "${API%/api/*}/health/ready"; echo

step "1. Create a session at QR point $KIOSK   (POST /sessions)"
S="$(jq_post "$API/sessions" -H 'Content-Type: application/json' -d "{\"kioskId\":\"$KIOSK\"}")"
echo "$S" | json "d['data']['kioskInfo']"
SID="$(echo "$S" | json "d['data']['sessionId']")"
TOK="$(echo "$S" | json "d['data']['sessionToken']")"
echo "sessionId = $SID   (sessionToken received: ${#TOK} chars — sent as X-Session-Token from now on)"

step "2. Upload a document   (POST /sessions/:id/documents, multipart field 'document')"
curl -sS -X POST "$API/sessions/$SID/documents" -H "X-Session-Token: $TOK" -F "document=@$FILE" | show 500

step "3. Create the print job — the server computes the price   (POST /sessions/:id/print-jobs)"
J="$(jq_post "$API/sessions/$SID/print-jobs" -H "X-Session-Token: $TOK" -H 'Content-Type: application/json' -d '{"colorMode":"bw","copies":2}')"
echo "$J" | json "d['data']['pricing']"
JOB="$(echo "$J" | json "d['data']['jobId']")"
echo "jobId = $JOB"

step "4. Pay (mock): create order → simulate success → verify   (POST /print-jobs/:id/payment/order …)"
O="$(jq_post "$API/print-jobs/$JOB/payment/order" -H "X-Session-Token: $TOK" -H 'Content-Type: application/json' -d '{}')"
OID="$(echo "$O" | json "d['data']['orderId']")"
echo "orderId = $OID"
SS="$(jq_post "$API/payment/mock/simulate-success" -H "X-Session-Token: $TOK" -H 'Content-Type: application/json' -d "{\"orderId\":\"$OID\"}")"
PID="$(echo "$SS" | json "d['data']['paymentId']")"
SIG="$(echo "$SS" | json "d['data']['signature']")"
jq_post "$API/payment/verify" -H "X-Session-Token: $TOK" -H 'Content-Type: application/json' \
  -d "{\"orderId\":\"$OID\",\"paymentId\":\"$PID\",\"signature\":\"$SIG\"}" | json "d['message']"
echo "customer sees job status: $(curl -sS "$API/queue/jobs/$JOB" -H "X-Session-Token: $TOK" | json "d['data']['status']")"

step "5. Enroll a printer — what a Raspberry Pi does once   (POST /queue/printers/enroll)"
KID="$(echo "SELECT id FROM kiosks WHERE kiosk_id = '$KIOSK'" | $PSQL | head -1)"
[ -n "$KID" ] || { echo "Could not read the kiosk's UUID with: $PSQL — set PSQL to a working psql command." >&2; exit 1; }
PRINTER="RPI_SMOKE_$(date +%s)"
E="$(jq_post "$API/queue/printers/enroll" -H 'Content-Type: application/json' -H "X-Provisioning-Token: $TOKEN_FOR_ENROLL" \
  -d "{\"printerId\":\"$PRINTER\",\"kioskId\":\"$KID\",\"name\":\"Smoke test printer\",\"capabilities\":{\"supportsColor\":true,\"supportsDoubleSided\":true,\"maxCopies\":50,\"supportedPaperSizes\":[\"a4\"]}}")"
KEY="$(echo "$E" | json "d['data']['apiKey']")"
echo "enrolled $PRINTER (API key received: ${#KEY} chars — shown only once, then only its hash is stored)"
pc() { curl -sS -X POST "$API/queue/$1" -H "X-Printer-Id: $PRINTER" -H "X-Printer-Key: $KEY" -H 'Content-Type: application/json' -d "$2"; }

step "6. Heartbeat, then poll — the Pi claims the job   (POST /queue/heartbeat, /queue/poll)"
pc heartbeat '{"status":"online"}' | json "d['data']"
P="$(pc poll '{}')"
echo "$P" | python3 -c "import sys,json,re; s=json.dumps(json.load(sys.stdin),indent=2); print(re.sub(r'https?://[^\"]+','<pre-signed document url>',s)[:700])"
CLAIMED="$(echo "$P" | json "(d.get('data') or {}).get('jobId')")"
[ "$CLAIMED" = "$JOB" ] || { echo "Expected to claim $JOB but got: $CLAIMED (another queued job at this kiosk?)" >&2; exit 1; }

step "7. Report progress — printing, then completed   (POST /queue/jobs/:id/status)"
pc "jobs/$JOB/status" '{"status":"printing","printedPages":1}' | json "d['data']"
pc "jobs/$JOB/status" '{"status":"completed","printedPages":2}' | json "d['data']"

step "8. The customer's view"
echo "job status: $(curl -sS "$API/queue/jobs/$JOB" -H "X-Session-Token: $TOK" | json "d['data']['status']")"

printf '\n\033[1;32m✓ Whole flow works: customer → payment → queue → printer → done.\033[0m\n'
