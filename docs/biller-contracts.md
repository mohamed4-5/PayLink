# Biller contracts (implemented by the mock server and the adapters)

Mock server: `mock-billers/server.mjs`, port 4010. Every biller can be told to misbehave:

```bash
curl -X POST localhost:4010/__control/electroco -H 'content-type: application/json' \
  -d '{"mode":"timeout","latencyMs":12000}'   # mode: ok | fail | timeout | down
curl -X POST localhost:4010/__control/aquaco -d '{"mode":"fail","failCode":"57"}' -H 'content-type: application/json'
curl -X POST localhost:4010/__control/topupnet -d '{"duplicateCallback":true,"callbackDelayMs":3000}' -H 'content-type: application/json'
curl -X POST localhost:4010/__control/sms -d '{"mode":"down"}' -H 'content-type: application/json'
curl -X POST localhost:4010/__control/reset
curl localhost:4010/__control          # state: payments received, SMS/push sent
```

The payment reference sent by PayLink is the idempotency key: paying the same reference twice returns
the first result.

## ElectroCo (electricity), REST JSON, under 1 s

v1 (pounds): `GET /electroco/v1/bills?meter_number=M` -> `{"amount_due":"350.00"}`;
`POST /electroco/v1/payments {"reference","meter_number","amount":"350.00"}` -> `{"status":"PAID","electro_ref"}` or 422 `{"status":"FAILED","error_code","message"}`;
`GET /electroco/v1/payments/{reference}` -> `{"status":"PAID"}` or 404 `{"status":"NOT_FOUND"}`.

v2 (piasters, signed): `GET /electroco/v2/bills/{meterId}` -> `{"dueAmountPiasters":35000}`;
`POST /electroco/v2/payments {"paymentRef","meterId","amountPiasters":35000}` -> `{"result":"SUCCESS","transactionId"}` or `{"result":"DECLINED","reasonCode"}`;
`GET /electroco/v2/payments/{paymentRef}` -> `{"result":...}` or 404 `{"result":"UNKNOWN_REF"}`.
Headers on every v2 request: `X-Electro-Timestamp` (ISO time) and
`X-Electro-Signature = hex(HMAC-SHA256(ELECTROCO_V2_SECRET, "<timestamp>.<METHOD>.<path>.<body>"))`; wrong signature -> 401.

## AquaCo (water), SOAP-style XML, 2 to 4 s

`POST /aquaco/soap`, header `SOAPAction: urn:aquaco:billing#<Action>`, namespace `urn:aquaco:billing`.

| Action | Request elements | Response elements |
|---|---|---|
| InquireBill | AccountNo | ResultCode, AmountDue (pounds) |
| PayBill | TxnRef, AccountNo, Amount (pounds) | ResultCode, AquaRef |
| QueryPayment | TxnRef | ResultCode (25 = unknown reference), AquaRef |

Result codes: `00` success, `14` account not found, `51` amount higher than the bill (AquaCo rejects
payments above the bill), `57` account closed, `96` system error (PayLink treats it as Unknown).

## TopUpNet (mobile top-up), asynchronous REST JSON

`POST /topupnet/api/topups {"ref","msisdn","amount_piasters","callback_url"}` -> 202 `{"status":"ACCEPTED","topup_id"}`.
Later TopUpNet calls `callback_url` with `{"ref","topup_id","status":"success"|"failed","reason?","error_code?"}`
(PayLink's callback URL carries the shared token). `GET /topupnet/api/topups/{ref}` -> `{"status":"PENDING"|"SUCCESS"|"FAILED"}`.

## NetCo (internet), daily batch CSV (optional biller)

No live API. PayLink lists queued payments at `GET /admin/billers/NET_CO/batch-file`
(`payment_reference,subscriber_id,amount_egp`). NetCo's result file is imported as a settlement file.

## Settlement files (all billers)

`GET /<biller>/settlement.csv?date=YYYY-MM-DD` on the mock, uploaded to PayLink with
`POST /reconciliation/settlement-files`. Format:

```
payment_reference,biller_reference,amount_egp,status
PAY-1734550000000-...,ELE-1a2b3c4d,350.00,PAID
```

## SMS and push providers

`POST /sms/send {"to","text"}`, `POST /push/send {"accountId","body"}`; 200 when accepted, 503 when `mode=down`.
