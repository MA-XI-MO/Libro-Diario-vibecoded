# Libro Diario (DEBE y HABER)

Aplicación móvil Android (hecha con **Capacitor**) y servidor casero en Linux (**FastAPI + SQLite**) para llevar el registro de préstamos y deudas entre amigos en formato contable **DEBE y HABER**, sin pagar servidores externos y cuidando la batería de los celulares.

## ¿Cómo funciona?

- **App Android offline-first (`app/`):** Empaquetada con Capacitor sobre HTML/CSS/JS liviano. Guarda todos los movimientos localmente en el celular (**IndexedDB**) para funcionar sin internet y sin consumir recursos en segundo plano.
- **Sincronización sin polling:** La app **no** hace peticiones periódicas en segundo plano. Solo intenta sincronizar (usando `CapacitorHttp` nativo en Android con timeout corto) al abrir la app, al volver del segundo plano, al cargar/anular un movimiento o al tocar el botón manual de sincronizar.
- **Modelo contable inmutable:** Cada préstamo o pago se registra como un asiento con UUID propio y anulación monotónica. Sincronizar consiste en intercambiar deltas por `server_seq` sin conflictos de saldo; las tablas de **DEBE / HABER** y los saldos netos se calculan automáticamente.
- **Servidor en PC Linux (`backend/`):** API liviana en Python (FastAPI) con base de datos SQLite local (modo WAL) que corre automáticamente mediante `systemd` cuando la PC está prendida.
- **Conexión remota (`Tailscale`):** Permite sincronizar desde cualquier Wi-Fi o datos móviles (4G/5G) con HTTPS automático sin abrir puertos en el router ni pagar hosting.

## Estructura del proyecto

```text
Libro-Diario-vibecoded/
├── backend/
│   ├── database.py       # SQLite (WAL), sync idempotente por server_seq y cálculo de saldos
│   ├── models.py         # Esquemas Pydantic de validación
│   ├── main.py           # API FastAPI (/api/health, /api/sync, /api/asientos, /api/resumen, /descargar-apk)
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

## Compilar el APK para Android (en Linux)

Cada vez que modifiques algo en `app/www/`, corré:

```bash
cd ~/Proyectos/Libro-Diario-vibecoded
./scripts/build-apk.sh
```

El instalador queda generado en `dist/Libro-Diario.apk` (~4,7 MB). **No** hay que comprimir ni enviar toda la carpeta del proyecto: solo ese archivo `.apk`.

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

## Configuración de Tailscale en la PC Linux (una sola vez)

```bash
sudo tailscale up
sudo tailscale serve --bg http://127.0.0.1:8000
```

`tailscale serve` publica una URL fija con HTTPS (del estilo `https://<tu-pc>.<tu-tailnet>.ts.net`).

### Regla recomendada en `firewalld` (acceso por IP fija de Tailscale)

Algunos navegadores o versiones de Android (con *DNS seguro* / *DNS privado*) ignoran el MagicDNS de Tailscale y tiran `DNS_PROBE_POSSIBLE` al abrir dominios `.ts.net`. Para evitar problemas de DNS sin exponer puertos en redes Wi-Fi públicas, permití el puerto `8000` **únicamente desde el rango privado de Tailscale (`100.64.0.0/10`)**:

```bash
sudo firewall-cmd --permanent --zone=public --add-rich-rule='rule family="ipv4" source address="100.64.0.0/10" port protocol="tcp" port="8000" accept'
sudo firewall-cmd --reload
```

Consultá la IP fija de tu PC con `tailscale ip -4` (ej. `100.x.y.z`) y usá `http://<IP-tailscale>:8000` (el tráfico igual viaja cifrado de punta a punta por WireGuard dentro de Tailscale).

*(Alternativa sin instalar Tailscale en los celulares: usar `sudo tailscale funnel --bg http://127.0.0.1:8000` junto con `LIBRO_SYNC_TOKEN` configurado).*

## Instalación y configuración en cada celular Android (cliente)

Cada celular necesita **dos apps** trabajando juntas: **Tailscale** (el túnel privado) y **Libro Diario** (nuestro `.apk`).

### Paso 1: Conectar el celular a Tailscale
1. Instalá **Tailscale** desde Google Play Store.
2. **En tu celular:** iniciá sesión con tu misma cuenta de Tailscale y activá el switch.
3. **En el celular de un amigo:**
   - Tu amigo crea o inicia sesión con **su propia cuenta** (no compartas tu contraseña).
   - Desde tu panel web de Tailscale (`https://login.tailscale.com/admin/machines`), elegí tu PC Linux → **Share...** y pasale el link de invitación.
   - *Si al abrir el link en Android tira `DNS_PROBE_POSSIBLE` en `login.tailscale.com`*: apagá temporalmente el switch de Tailscale/VPN mientras acepta la invitación, abrí el link directo en Chrome usando **datos móviles (4G/5G)** o configurá en Android *DNS privado → `dns.google`*.
   - Una vez aceptada la invitación, tu amigo abre la app de Tailscale y activa el switch.

### Paso 2: Instalar o actualizar `Libro-Diario.apk`
Elegí cualquiera de estas dos formas:
- **Opción A (más rápida — descarga directa):** con Tailscale encendido en el celular, abrí Chrome y entrá a:
  ```text
  http://<IP-tailscale>:8000/descargar-apk
  ```
  *(o `https://<tu-pc>.<tu-tailnet>.ts.net/descargar-apk` si tu celular resuelve MagicDNS).*
- **Opción B (enviar archivo):** pasá **únicamente** el archivo `dist/Libro-Diario.apk` como **Documento** por WhatsApp o Telegram *(Gmail bloquea adjuntos `.apk`)*.

Al tocar el `.apk` en Android, otorgá permiso para **"Instalar apps desconocidas"** desde esa app. Para actualizar a una nueva versión, instalá el nuevo `.apk` encima del anterior sin desinstalar (conserva tus movimientos locales).

### Paso 3: Configurar la app Libro Diario
1. Abrí **Libro Diario** y escribí **tu nombre** (procuren usar el mismo nombre entre amigos para que agrupe bien las cuentas).
2. En **URL del servidor Linux**, pegá `http://<IP-tailscale>:8000` (recomendado en Android para evitar errores de DNS) o tu URL HTTPS `https://<tu-pc>.<tu-tailnet>.ts.net`, y tocá **Guardar ajustes**.
3. En **Ajustes**, tocá **Probar conexión** para confirmar que responde el servidor. Si falla, el cuadro de estado en Ajustes muestra el motivo exacto del error (Tailscale desconectado, timeout, clave inválida, etc.).

## Pruebas

```bash
cd ~/Proyectos/Libro-Diario-vibecoded
backend/.venv/bin/python -m unittest discover -s backend -p "test_*.py" -v
```

## Estado actual

- [x] Arquitectura definida y entorno preparado (Node.js, JDK 21, Android SDK, Python venv)
- [x] Backend FastAPI + SQLite con endpoint de sincronización y `/descargar-apk`
- [x] Frontend offline-first (DEBE/HABER + IndexedDB + sync por eventos + `CapacitorHttp` nativo)
- [x] Compilación del `.apk` con Capacitor (`scripts/build-apk.sh`)
- [x] Configuración de Tailscale y servicio `systemd` en Linux
