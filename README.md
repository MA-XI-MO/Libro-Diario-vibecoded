# Libro Diario (DEBE y HABER)

Aplicación móvil Android (hecha con **Capacitor**) y servidor casero en Linux (**FastAPI + SQLite**) para llevar el registro de préstamos y deudas entre amigos en formato contable **DEBE y HABER**, sin pagar servidores externos y cuidando la batería de los celulares.

## ¿Cómo funciona?

- **App Android offline-first (`app/`):** Empaquetada con Capacitor sobre HTML/CSS/JS liviano. Guarda todos los movimientos localmente en el celular para funcionar sin internet y sin consumir recursos en segundo plano.
- **Sincronización sin polling:** La app **no** hace peticiones periódicas en segundo plano. Solo intenta sincronizar (con un timeout corto) al abrir la app, al cargar un movimiento nuevo o al tocar el botón manual de sincronizar.
- **Modelo contable inmutable:** Cada préstamo o pago se registra como un asiento con UUID propio. Sincronizar consiste en intercambiar asientos faltantes sin conflictos de saldo; las tablas de **DEBE / HABER** y los saldos netos se calculan automáticamente.
- **Servidor en PC Linux (`backend/`):** API liviana en Python (FastAPI) con base de datos SQLite local que corre únicamente cuando la PC está prendida.
- **Conexión remota (`Tailscale`):** Permite sincronizar desde cualquier Wi-Fi o datos móviles (4G/5G) sin abrir puertos en el router ni pagar hosting.

## Estructura del proyecto

```text
Libro-Diario-vibecoded/
├── backend/          # Servidor FastAPI + SQLite (corre en la PC Linux)
├── app/              # App móvil Android (Capacitor + HTML/CSS/JS offline-first)
└── README.md
```

## Estado actual

- [x] Arquitectura definida y entorno preparado (Node.js, JDK 21, Android SDK, Python venv)
- [ ] Backend FastAPI + SQLite con endpoint de sincronización
- [ ] Frontend offline-first (DEBE/HABER + IndexedDB + sync por eventos)
- [ ] Compilación del `.apk` con Capacitor
- [ ] Configuración de Tailscale y servicio `systemd` en Linux
