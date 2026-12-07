# HopWeb Notification Server

Lightweight poll-based notification inbox for HopWeb. **No FCM / Firebase Messaging.**

## API

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| GET | `/health` | no | Health check |
| POST | `/v1/register` | no | `{ "uid": "..." }` device register |
| POST | `/v1/push` | Bearer API key | Admin push `{ title, body, uids? }` |
| GET | `/v1/pending?uid=&after=` | no | App poll |

## Local run

```bash
npm install
export HOPWEB_NOTIF_KEY="your-secret-key"
npm start
```

## Render deploy

See parent instructions in the chat / `DEPLOY.md`.
