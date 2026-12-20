# Libro Diario (DEBE y HABER)

Aplicación móvil Android (hecha con **Capacitor**) y servidor casero en Linux (**FastAPI + SQLite**) para llevar el registro de préstamos y deudas entre amigos en formato contable **DEBE y HABER**, sin pagar servidores externos y cuidando la batería de los celulares.

## ¿Cómo funciona?

- **App Android offline-first (`app/`):** Empaquetada con Capacitor sobre HTML/CSS/JS liviano. Guarda todos los movimientos localmente en el celular (**IndexedDB**) para funcionar sin internet y sin consumir recursos en segundo plano.
- **Sincronización sin polling:** La app **no** hace peticiones periódicas en segundo plano. Solo intenta sincronizar (con un timeout corto de ~3 segundos) al abrir la app, al volver del segundo plano, al cargar/anular un movimiento o al tocar el botón manual de sincronizar.
- **Modelo contable inmutable:** Cada préstamo o pago se registra como un asiento con UUID propio y anulación monotónica. Sincronizar consiste en intercambiar deltas por `server_seq` sin conflictos de saldo; las tablas de **DEBE / HABER** y los saldos netos se calculan automáticamente.
- **Servidor en PC Linux (`backend/`):** API liviana en Python (FastAPI) con base de datos SQLite local (modo WAL) que corre automáticamente mediante `systemd` cuando la PC está prendida.
- **Conexión remota (`Tailscale`):** Permite sincronizar desde cualquier Wi-Fi o datos móviles (4G/5G) con HTTPS automático sin abrir puertos en el router ni pagar hosting.

## Estructura del proyecto

```text
Libro-Diario-vibecoded/
├── backend/
│   ├── database.py       # SQLite (WAL), sync idempotente por server_seq y cálculo de saldos
│   ├── models.py         # Esquemas Pydantic de validación
│   ├── main.py           # API FastAPI (/api/health, /api/sync, /api/asientos, /api/resumen)
│   ├── test_backend.py   # Pruebas automatizadas de sincronización y validación
│   └── requirements.txt
├── app/
│   ├── capacitor.config.json
│   ├── android/          # Proyecto Android generado por Capacitor
│   └── www/              # Frontend offline-first (IndexedDB, DEBE/HABER, sync por eventos)
├── deploy/
│   └── libro-diario.service  # Servicio systemd de usuario para autoarranque en Linux
├── scripts/
│   └── build-apk.sh      # Sincroniza Capacitor y compila dist/Libro-Diario.apk
└── README.md
```

## Compilar el APK para Android

Cada vez que modifiques algo en `app/www/`, corré:

```bash
cd ~/Proyectos/Libro-Diario-vibecoded
./scripts/build-apk.sh
```

El instalador queda generado en `dist/Libro-Diario.apk` (listo para pasarlo a los celulares por cable USB, WhatsApp o Telegram).

## Servicio automático en Linux (`systemd`)

El servidor se instala como servicio de usuario para arrancar automáticamente al iniciar sesión:

```bash
mkdir -p ~/.config/systemd/user
cp deploy/libro-diario.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now libro-diario.service
```

Comandos útiles:

```bash
systemctl --user status libro-diario.service   # Ver estado
journalctl --user -u libro-diario.service -f   # Ver logs en vivo
systemctl --user restart libro-diario.service  # Reiniciar
```

*(Opcional)* Para exigir una clave de grupo en la sincronización, creá `~/.config/libro-diario.env` con:

```bash
LIBRO_SYNC_TOKEN=tu-clave-secreta
```

y reiniciá el servicio.

## Conexión desde los celulares con Tailscale

1. En tu PC Linux (una sola vez):
   ```bash
   sudo tailscale up
   sudo tailscale serve --bg http://127.0.0.1:8000
   ```
   `tailscale serve` te va a mostrar una URL fija con HTTPS (por ejemplo `https://maximo-hplaptop15ef2xxx.<tu-tailnet>.ts.net`), sin necesidad de abrir puertos en `firewalld` ni en el router.
2. En cada celular Android:
   - Instalá `dist/Libro-Diario.apk`.
   - Instalá la app de **Tailscale** e iniciá sesión (o aceptá la invitación de máquina compartida desde tu panel de Tailscale).
   - En **Libro Diario → Ajustes**, pegá esa URL `https://...ts.net` y tocá **Probar conexión**.

*(Alternativa sin instalar Tailscale en los celulares: usar `sudo tailscale funnel --bg http://127.0.0.1:8000` junto con `LIBRO_SYNC_TOKEN` configurado).*

## Pruebas

```bash
cd ~/Proyectos/Libro-Diario-vibecoded
backend/.venv/bin/python -m unittest discover -s backend -p "test_*.py" -v
```

## Estado actual

- [x] Arquitectura definida y entorno preparado (Node.js, JDK 21, Android SDK, Python venv)
- [x] Backend FastAPI + SQLite con endpoint de sincronización
- [x] Frontend offline-first (DEBE/HABER + IndexedDB + sync por eventos)
- [x] Compilación del `.apk` con Capacitor (`scripts/build-apk.sh`)
- [x] Configuración de Tailscale y servicio `systemd` en Linux
