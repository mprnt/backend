# Postman

`mprnt-customer-session.postman_collection.json` exercises the customer (QR app) side:
create a session, upload a document, preview / download / delete it.

1. Start the API locally — see [docs/onboarding/LOCAL_SETUP.md](../docs/onboarding/LOCAL_SETUP.md).
2. Import the collection into Postman. `baseUrl` defaults to `http://localhost:3000`.
3. Run the requests in order. **Create Session** saves `sessionId` and `sessionToken`; every other
   request sends the token as `X-Session-Token`, so run it first (and again once a session expires).
4. For the upload request, pick `fixtures/test-image.png` (or `fixtures/test.txt` to see a rejected type).

This collection stops at documents. The rest of the flow (print job, payment, printer) is easiest to follow
with curl — see [docs/platforms/customer-qr-app.md](../docs/platforms/customer-qr-app.md) — and the
live, always-current API reference is Swagger at `http://localhost:3000/api-docs`.
