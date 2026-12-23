# Libro Diario (DEBE y HABER)

Aplicación web instalable (**PWA offline-first**) alojada gratis en **GitHub Pages** y servidor casero en Linux (**FastAPI + SQLite**) expuesto bajo demanda con **Tailscale Funnel**, para llevar el registro de préstamos y deudas entre amigos en formato contable **DEBE y HABER** sin pagar hosting 24/7 ni instalar apps VPN en los celulares.

## ¿Cómo funciona?

- **Página web instalable offline-first (`app/www/` → GitHub Pages):**
  - Siempre disponible en `https://ma-xi-mo.github.io/Libro-Diario-vibecoded/` (incluso cuando tu PC Linux está apagada).
  - Usa **Service Worker** (`sw.js`) + `manifest.json` para fijarse en la pantalla de inicio del celular (Android o iPhone) y abrir **100% sin internet**.
  - Guarda todos los movimientos en **IndexedDB** del navegador del celular.
- **Sincronización sin polling:** La web **no** hace peticiones periódicas en segundo plano. Solo intenta sincronizar (timeout corto de ~4,5 s) al abrirla, al volver a la pestaña, al cargar/anular un movimiento o al tocar **Sincronizar**.
- **Modelo contable inmutable:** Cada préstamo o pago se registra como un asiento con UUID propio y anulación monotónica. Sincronizar consiste en intercambiar deltas por `server_seq` sin conflictos de saldo; las tablas de **DEBE / HABER** y los saldos netos se calculan automáticamente.
- **Servidor en PC Linux (`backend/`):** API liviana en Python (FastAPI) con base de datos SQLite local (modo WAL) que corre automáticamente mediante `systemd` cuando la PC está prendida.
- **Acceso remoto sin VPN en los celulares (`Tailscale Funnel` + `LIBRO_SYNC_TOKEN`):**
  - `tailscale funnel` publica una URL HTTPS fija directo a tu PC Linux accesible desde cualquier navegador normal (Wi-Fi o 4G/5G).
  - Todos los endpoints `/api/*` (incluyendo `/api/health`) exigen el header `X-Sync-Token` configurado en `~/.config/libro-diario.env`.

## Estructura del proyecto

```text
Libro-Diario-vibecoded/
├── .github/workflows/
│   └── pages.yml             # Despliegue automático de app/www a GitHub Pages
├── backend/
│   ├── database.py           # SQLite (WAL), sync idempotente por server_seq y cálculo de saldos
│   ├── models.py             # Esquemas Pydantic de validación
│   ├── main.py               # API FastAPI protegida por LIBRO_SYNC_TOKEN
│   ├── test_backend.py       # Pruebas automatizadas de sincronización y seguridad
│   └── requirements.txt
├── app/
│   └── www/                  # PWA offline-first (HTML/CSS/JS, IndexedDB, sw.js, manifest.json)
├── deploy/
│   └── libro-diario.service  # Servicio systemd de usuario para autoarranque en Linux
├── scripts/
│   └── build-apk.sh          # (Opcional) Compilación del APK con Capacitor
└── README.md
```

## Configuración en la PC Linux (una sola vez)

### 1. Clave de grupo y servicio automático (`systemd`)
Creá `~/.config/libro-diario.env` con tu clave secreta compartida:

```bash
cat <<'EOF' > ~/.config/libro-diario.env
LIBRO_SYNC_TOKEN=tu-clave-secreta
EOF
chmod 600 ~/.config/libro-diario.env
```

Habilitá el servicio de usuario para que el backend arranque solo al prender tu sesión:

```bash
mkdir -p ~/.config/systemd/user
cp deploy/libro-diario.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now libro-diario.service
```

### 2. Exponer la API con `Tailscale Funnel` (sin instalar Tailscale en los celulares)

```bash
sudo systemctl enable --now tailscaled
sudo tailscale up
sudo tailscale funnel --bg http://127.0.0.1:8000
```

*(La primera vez que corrés `tailscale funnel`, Tailscale te da un link para habilitar Funnel en tu cuenta con un clic).*

### 3. Activar GitHub Pages en el repositorio (una sola vez)
En GitHub → **Settings → Pages → Build and deployment → Source**: elegir **GitHub Actions**. Con cada `git push` a `main`, la PWA se actualiza sola en:

```text
https://ma-xi-mo.github.io/Libro-Diario-vibecoded/
```

## Uso en los celulares (Android o iPhone)

1. Abrí en Chrome / Safari:
   ```text
   https://ma-xi-mo.github.io/Libro-Diario-vibecoded/
   ```
2. *(Recomendado)* Tocá el menú del navegador → **"Agregar a pantalla de inicio" / "Instalar app"** para tenerla como app con ícono propio y acceso offline.
3. En la pantalla inicial:
   - Escribí **tu nombre** (procuren escribir los nombres igual entre amigos).
   - Dejá la **URL del servidor Linux** pre-cargada (`https://maximo-hplaptop15ef2xxx.tailc71d5b.ts.net`).
   - Pegá la **Clave de grupo** (`LIBRO_SYNC_TOKEN`).
4. Listo: ya podés cargar préstamos y pagos aunque la PC Linux esté apagada. Cuando la PC se prenda, tocás el indicador superior o **Sincronizar** y se actualizan ambos celulares.

## Pruebas

```bash
cd ~/Proyectos/Libro-Diario-vibecoded
backend/.venv/bin/python -m unittest discover -s backend -p "test_*.py" -v
```

## Estado actual

- [x] Arquitectura definida y entorno preparado (Python venv, SQLite, Node.js)
- [x] Backend FastAPI + SQLite con sync delta y protección completa por `LIBRO_SYNC_TOKEN`
- [x] Frontend PWA offline-first (DEBE/HABER + IndexedDB + Service Worker + sync por eventos)
- [x] Despliegue automático a GitHub Pages (`.github/workflows/pages.yml`)
- [x] Servicio `systemd` en Linux + publicación HTTPS con `Tailscale Funnel`
