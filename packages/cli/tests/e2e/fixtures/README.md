# Test certificate

`localhost.key` and `localhost.crt` are a test-only private key and self-signed
certificate for `localhost` and `127.0.0.1`. Only the e2e tests trust them, by passing
`NODE_EXTRA_CA_CERTS=<path to localhost.crt>` to the CLI, so it talks to the fake Tinify
API in `../fake-api.ts`. They protect nothing.

Made once, valid until 2126:

```bash
openssl req -x509 -newkey rsa:2048 -nodes -keyout localhost.key -out localhost.crt \
  -days 36500 -subj "/CN=localhost" -addext "subjectAltName=IP:127.0.0.1,DNS:localhost"
```
