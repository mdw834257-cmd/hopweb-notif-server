# Deploy on Render (free)

1. Push this folder to a GitHub repo (e.g. `hopweb-notif-server`).
2. Render.com → New → Web Service → connect repo.
3. Settings:
   - Runtime: Node
   - Build: `npm install`
   - Start: `npm start`
   - Instance: Free
4. Environment:
   - `HOPWEB_NOTIF_KEY` = long random secret (same key goes in Admin + optional app)
5. Deploy → copy URL e.g. `https://hopweb-notif-xxxx.onrender.com`
6. Test: open `https://YOUR.onrender.com/health`
