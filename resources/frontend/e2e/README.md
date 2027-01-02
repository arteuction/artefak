# The way of a buyer, in a real browser

One story: four people register, one becomes an artist, works get pictures and go on sale, one is paid for after an
offer, money is given back, and two people bid for the other. Everything is real except Stripe: website, API, database,
storage, mail and live bids. `stripe/stand-in.mjs` takes the place of Stripe, so this does not prove that the real
Stripe answers in the same way.

The story needs an **empty** installation, because it makes the first admin. From the root of the repository:

```bash
mkdir -p resources/frontend/e2e/certificates
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=api.stripe.com -addext subjectAltName=DNS:api.stripe.com \
  -keyout resources/frontend/e2e/certificates/key.pem -out resources/frontend/e2e/certificates/cert.pem
chmod 644 resources/frontend/e2e/certificates/*.pem
docker compose -f docker-compose.nestjs.yml -f docker-compose.browser-test.yml up -d --build --wait website

cd resources/frontend
npx playwright install chromium
npm run test:browser
```

Only the containers of this installation trust the certificate. `BROWSER_CHANNEL=chrome` uses the Chrome of this
computer, and then `playwright install` is not needed. When a step fails, `playwright-report` has a picture of each
window and everything that happened.
