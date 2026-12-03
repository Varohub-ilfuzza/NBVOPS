# AirNubeiro ACARS — v6.2.0

Estación de dispatch TELEX/CPDLC y OPS Center de AirNubeiro (IVAO). Versión web: usa por defecto el proxy de Cloudflare (nbv-proxy). En el PC, lo recomendable es START-ACARS.bat.

Creado por Varo para AirNubeiro.

Desde la 6.2 el Worker incluye el monitor de flota (Durable Object `Monitor` y API `/api/*`). El servidor solo envía a Discord con `MONITOR=on`; lo publicado es `sombra`. Despliegue y observación: `deploy/DEPLOY.md` del repositorio de código.
