# Libro Diario (DEBE y HABER)

Aplicación móvil Android (hecha con **Capacitor**) y servidor casero en Linux (**FastAPI + SQLite**) para llevar el registro de préstamos y deudas entre amigos en formato contable **DEBE y HABER**, sin pagar servidores externos y cuidando la batería de los celulares.

## ¿Cómo funciona?

- **App Android offline-first (`app/`):** Empaquetada con Capacitor sobre HTML/CSS/JS liviano. Guarda todos los movimientos localmente en el celular (**IndexedDB**) para funcionar sin internet y sin consumir recursos en segundo plano.
- **Sincronización sin polling:** La app **no** hace peticiones periódicas en segundo plano. Solo intenta sincronizar (con un timeout corto de ~3 segundos) al abrir la app, al volver del segundo plano, al cargar/anular un movimiento o al tocar el botón manual de sincronizar.
- **Modelo contable inmutable:** Cada préstamo o pago se registra como un asiento con UUID propio y anulación monotónica. Sincronizar consiste en intercambiar deltas por `server_seq` sin conflictos de saldo; las tablas de **DEBE / HABER** y los saldos netos se calculan automáticamente.
- **Servidor en PC Linux (`backend/`):** API liviana en Python (FastAPI) con base de datos SQLite local (modo WAL) que corre únicamente cuando la PC está prendida.
- **Conexión remota (`Tailscale`):** Permite sincronizar desde cualquier Wi-Fi o datos móviles (4G/5G) sin abrir puertos en el router ni pagar hosting.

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
└── README.md
```

## Cómo probarlo localmente en Linux

```bash
# Levantar el servidor (también sirve la interfaz web en http://localhost:8000)
cd ~/Proyectos/Libro-Diario-vibecoded
backend/.venv/bin/uvicorn backend.main:app --host 0.0.0.0 --port 8000
```

Opcionalmente podés proteger la sincronización con una clave de grupo:

```bash
LIBRO_SYNC_TOKEN="tu-clave" backend/.venv/bin/uvicorn backend.main:app --host 0.0.0.0 --port 8000
```

## Estado actual

- [x] Arquitectura definida y entorno preparado (Node.js, JDK 21, Android SDK, Python venv)
- [x] Backend FastAPI + SQLite con endpoint de sincronización
- [x] Frontend offline-first (DEBE/HABER + IndexedDB + sync por eventos)
- [ ] Compilación del `.apk` con Capacitor
- [ ] Configuración de Tailscale y servicio `systemd` en Linux
