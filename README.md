# AirNubeiro ACARS — v6.3.0

Estación de dispatch TELEX/CPDLC y OPS Center de AirNubeiro (IVAO). Versión web: usa por defecto el proxy de Cloudflare (nbv-proxy). En el PC, lo recomendable es START-ACARS.bat.

Creado por Varo para AirNubeiro.

Desde la 6.2 el Worker incluye el monitor de flota (Durable Object `Monitor` y API `/api/*`). El servidor solo envía a Discord con `MONITOR=on`; lo publicado es `sombra`. Despliegue y observación: `deploy/DEPLOY.md` del repositorio de código.

Desde la 6.3:
- **SIGMET en ruta** en ROUTE INFO y en Meteo, con datos mundiales de aviationweather.gov: banda de niveles, validez y «+N más» cuando hay muchos.
- **ATIS y ATC de VATSIM** en Meteo y en el Dispatch rápido. Si el feed de VATSIM no tiene ATIS, sale el de Hoppie, marcado «vía Hoppie».
- **Enlaces a NOTAM oficiales** (ENAIRE y OACI) en Meteo. Son solo enlaces: la app no trae datos de NOTAM. Uso solo en simulación.
- **«Seguir VATSIM»** en el OPS Center, apagada por defecto. Con ella, los vuelos de VATSIM con el prefijo de la VA aparecen junto a los de IVAO.
- **Llegada deducida**: en un vuelo de VATSIM la llegada puede ser solo deducida. Sus mensajes quedan pendientes hasta pulsar «Enviar llegada».
- El servidor sigue VATSIM solo si la variable `REDES` lo permite (`ivao,vatsim`); por defecto, solo IVAO. Ver `deploy/DEPLOY.md` del repositorio de código.
