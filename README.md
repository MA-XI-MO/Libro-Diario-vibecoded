# Libro Diario (DEBE y HABER)

Aplicación web instalable (**PWA offline-first**) alojada gratis en **GitHub Pages** y servidor casero en Linux (**FastAPI + SQLite**) expuesto bajo demanda con **Tailscale Funnel**, para llevar el registro de préstamos y deudas entre amigos en formato contable **DEBE y HABER** sin pagar hosting 24/7 ni instalar apps VPN en los celulares.

## ¿Cómo funciona?

- **Página web instalable offline-first (`app/www/` → GitHub Pages):**
  - Siempre disponible en `https://ma-xi-mo.github.io/Libro-Diario-vibecoded/` (incluso cuando tu PC Linux está apagada).
  - Usa **Service Worker** (`sw.js`) + `manifest.json` para fijarse en la pantalla de inicio del celular (Android o iPhone) y abrir **100% sin internet**.
  - Guarda la sesión, los amigos y todos los movimientos en **IndexedDB** del navegador.
- **Panel de Administración local (`http://localhost:8000/admin`):**
  - Accesible **exclusivamente desde la PC Linux** (bloquea peticiones remotas o reenviadas por Tailscale Funnel).
  - Permite crear usuarios con contraseña, cambiar contraseñas y eliminar cuentas.
- **Login y sistema de Amigos:**
  - Cada persona entra con el usuario y contraseña que creó el admin (adiós al problema de nombres distintos como `Maxi` vs `Maximo`).
  - Desde la pestaña **Amigos** se envían y aceptan solicitudes de amistad; al cargar un movimiento, solo se puede elegir entre tus amigos confirmados.
  - Cada usuario sincroniza únicamente sus propios asientos.
- **Sincronización sin polling:** La web **no** hace peticiones periódicas en segundo plano. Solo intenta sincronizar al abrirla, al volver a la pestaña, al cargar/anular un movimiento o al tocar **Sincronizar**.

## Estructura del proyecto

```text
Libro-Diario-vibecoded/
├── .github/workflows/
│   └── pages.yml             # Despliegue automático de app/www a GitHub Pages
├── backend/
│   ├── database.py           # SQLite (WAL): usuarios, sesiones, amistades y sync delta
│   ├── models.py             # Esquemas Pydantic de validación
│   ├── main.py               # API FastAPI + endpoints de admin local, auth, amigos y sync
│   ├── admin.html            # Panel de administración (solo localhost)
│   ├── test_backend.py       # Pruebas automatizadas end-to-end
│   └── requirements.txt
├── app/
│   └── www/                  # PWA offline-first (login, saldos, DEBE/HABER, amigos, sw.js)
├── deploy/
│   └── libro-diario.service  # Servicio systemd de usuario para autoarranque en Linux
└── README.md
```

## Configuración en la PC Linux

### 1. Servicio automático (`systemd`)
```bash
mkdir -p ~/.config/systemd/user
cp deploy/libro-diario.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now libro-diario.service
```

### 2. Exponer la API con `Tailscale Funnel`
```bash
sudo systemctl enable --now tailscaled
sudo tailscale up
sudo tailscale funnel --bg http://127.0.0.1:8000
```

### 3. Crear los usuarios desde el Panel de Admin
Con el servidor prendido, abrí en el navegador de tu PC Linux:

```text
http://localhost:8000/admin
```

Ahí creás tu usuario (ej. `Maximo`) y el de tus amigos (ej. `Facu`) con sus contraseñas.

## Uso en los celulares (Android o iPhone)

1. Abrí `https://ma-xi-mo.github.io/Libro-Diario-vibecoded/` y tocá **"Agregar a pantalla de inicio"**.
2. Iniciá sesión con el usuario y contraseña creados en el panel de admin.
3. En la pestaña **Amigos**, enviá o aceptá la solicitud de amistad con tu amigo.
4. Cargá préstamos y pagos desde el botón **`+`** eligiendo entre tus amigos confirmados (funciona incluso con la PC Linux apagada y sincroniza cuando vuelva a estar prendida).

## Pruebas

```bash
cd ~/Proyectos/Libro-Diario-vibecoded
backend/.venv/bin/python -m unittest discover -s backend -p "test_*.py" -v
```

## Estado actual

- [x] Backend FastAPI + SQLite con usuarios, sesiones Bearer, amistades y sync aislado por usuario
- [x] Panel de administración local (`/admin`, bloqueado para tráfico remoto)
- [x] Frontend PWA offline-first con login, pestaña Amigos y selector fijo de amigos
- [x] Despliegue automático a GitHub Pages (`.github/workflows/pages.yml`)
- [x] Servicio `systemd` en Linux + publicación HTTPS con `Tailscale Funnel`
