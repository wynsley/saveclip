# Backend de SaveClip

La app funciona sola con el **motor simulado** (`EXPO_PUBLIC_PROVIDER=mock`). Para resolver y descargar
contenido real, exportar publicaciones propias de TikTok y administrar cuentas y permisos, usa este backend con PostgreSQL.

## Por qué hace falta un servidor

- En YouTube, desde 720p el **audio y el video vienen separados**. Unirlos requiere `ffmpeg`, que no corre en el teléfono.
- Las plataformas cambian sus sistemas seguido. `yt-dlp` se actualiza a diario; actualizarlo en el servidor
  arregla a todos los usuarios sin publicar una nueva versión de la app.
- Algunos CDN exigen cabeceras o cookies que solo el servidor puede enviar.

## Cómo funciona

```
App ──POST /resolve {url}──▶ Backend ──yt-dlp -J──▶ plataforma
 ◀── { title, thumbnail, formats:[360p..4K] } ──┘
App ──GET /download?t=<token firmado>──▶ Backend ──ffmpeg (video/audio)──▶ MP4, MP3 o M4A
```

- `mode: "direct"`: el teléfono descarga del CDN (solo archivos con audio en CDN de `DIRECT_HOSTS`).
- `mode: "proxy"`: el backend une y entrega en streaming. **No guarda nada en disco.** Es lo normal en YouTube.
  Consume ancho de banda del servidor: ver `docs` de hosting en la Parte 3.
- TikTok no se resuelve desde enlaces del feed. La app usa OAuth y la Data Portability API para solicitar
  una exportación de las publicaciones de la cuenta que autoriza; no sirve para descargar contenido de otras
  cuentas. El backend extrae enlaces oficiales del ZIP y la app descarga directamente desde el CDN de TikTok.
  Los enlaces son temporales y están ligados a un grant firmado por cuenta, dispositivo y URL; backend y logs
  no guardan ni retransmiten el video. TikTok decide el formato de la exportación y no se garantiza que esté
  libre de marca de agua.

## Contrato

### `GET /health` → `200 { "ok": true, "uptime": 123 }`

### Identidad y cuenta

La app genera una credencial aleatoria por instalación y la guarda en SecureStore. Envía la credencial
como `Authorization: Bearer <installationId>`; PostgreSQL solo almacena su hash SHA-256. Una instalación
nueva crea un usuario `FREE`.

- `POST /devices/register`: registra o actualiza la versión y plataforma del dispositivo.
- `POST /auth/login`: autentica la cuenta administradora y vincula el dispositivo a su usuario.
- `POST /auth/logout`: desvincula el dispositivo y lo devuelve al plan `FREE`.
- `GET /me`: devuelve `userId`, `deviceId`, `role`, `status` y los permisos efectivos (`entitlements`).
- `POST /resolve` y las rutas de actividad requieren autenticación. El backend vuelve a comprobar rol y
  estado; nunca acepta el rol que mande la app.

Roles disponibles: `FREE`, `PREMIUM` y `ADMIN`. `PREMIUM` y `ADMIN` tienen los mismos permisos actuales.
No hay pagos ni una ruta pública para cambiar roles. El acceso de administrador está vinculado al icono
de usuario del encabezado de Explorar.

### `POST /resolve`

Cuerpo `application/json` (máx. 4 KB): `{ "url": "https://www.youtube.com/watch?v=..." }`

Respuesta `200`:

```json
{
  "id": "abc123",
  "platform": "youtube",
  "title": "Título",
  "thumbnail": "https://...",
  "duration": 212,
  "formats": [
    {
      "id": "h480",
      "mediaType": "video",
      "height": 480,
      "quality": "480p",
      "sizeBytes": 25000000,
      "mime": "video/mp4",
      "ext": "mp4",
      "hasAudio": true,
      "mode": "proxy",
      "url": "https://tu-backend/download?t=<token>"
    }
  ],
  "lockedFormats": [
    { "id": "h720", "mediaType": "video", "height": 720, "quality": "720p", "sizeBytes": 50000000 },
    {
      "id": "audio-mp3-320",
      "mediaType": "audio",
      "height": null,
      "bitrate": 320,
      "quality": "MP3 · 320 kbps",
      "sizeBytes": 8500000,
      "ext": "mp3"
    }
  ]
}
```

`formats` contiene opciones descargables para el plan actual; `lockedFormats` contiene solo metadatos de opciones Premium para que la app pueda mostrarlas deshabilitadas. Los elementos bloqueados no incluyen URL ni token de descarga. Si el usuario no tiene ninguna opción descargable, `formats` puede estar vacío siempre que haya opciones en `lockedFormats`. Solo se listan resoluciones que el contenido **realmente tiene**. Si no hay una pista de audio disponible, no se ofrecen formatos de audio.

### `GET /download?t=<token>`

Token firmado (HMAC-SHA256), válido 15 min. Responde video MP4 o audio MP3/M4A en streaming.
No hay `Content-Length`: se envía `X-Estimated-Size` y la app calcula el progreso con el tamaño estimado.
**No admite reanudación**: si se corta, la app reinicia esa descarga.

### Exportación oficial de TikTok

La integración requiere que Login Kit y el scope de Data Portability estén aprobados para la app de TikTok.
Configura `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` y `TIKTOK_REDIRECT_URI` únicamente en `backend/.env`.
El redirect URI debe ser HTTPS y coincidir exactamente con el registrado en TikTok; el backend redirige a
`saveclip://tiktok/callback` después de completar o cancelar OAuth.

- `POST /tiktok/oauth/start` → crea un estado OAuth de un solo uso y devuelve `authorizationUrl`.
- `GET /tiktok/oauth/callback` → valida el estado, intercambia el código y cifra los tokens antes de guardarlos.
- `GET /tiktok/connection` → indica si la cuenta está conectada y la integración configurada.
- `POST /tiktok/exports` → solicita la categoría `video` de la exportación oficial.
- `GET /tiktok/exports/latest` y `GET /tiktok/exports/:requestId` → consulta el estado de TikTok.
- `GET /tiktok/exports/:requestId/videos` → solo cuando la exportación está lista, devuelve videos propios con
  enlaces HTTPS de CDN permitidos y grants de descarga de corta duración.

La interfaz de Cuenta permite conectar la cuenta, solicitar la exportación, actualizar su estado y descargar
las publicaciones devueltas. El procesamiento es asíncrono y depende de la disponibilidad de TikTok. Los
grants de descarga se requieren al registrar actividad TikTok; el registro almacena solo metadatos de
actividad, nunca la URL ni el archivo. Desconectar la app desde los ajustes de TikTok revoca el consentimiento.

### Auditoría de actividad

- `POST /downloads` inicia el registro de una descarga y crea también un `job`. Acepta `platform`,
  `mediaType`, `height`, `bitrate` y `sizeBytes`; se vuelven a validar los permisos del plan.
- `PATCH /downloads/:id` finaliza el registro con `status: "COMPLETED"` o `"FAILED"` y, opcionalmente,
  `sizeBytes` y `errorCode`. Solo el dispositivo propietario puede actualizarlo.

Se guarda únicamente metadato de actividad: no se almacena la URL ni el contenido descargado. Los estados
de WhatsApp se leen y copian localmente; el backend registra solo la plataforma y el estado de guardado,
nunca el archivo ni su URI.

### Permisos por plan

| Permiso                                                    | FREE           | PREMIUM / ADMIN                    |
| ---------------------------------------------------------- | -------------- | ---------------------------------- |
| YouTube, Instagram y Facebook                              | Sí             | Sí                                 |
| TikTok (solo exportación oficial de publicaciones propias) | Sí             | Sí                                 |
| Estados de WhatsApp                                        | No             | Sí                                 |
| Resolución de video                                        | Hasta 480p     | Todas las que ofrezca el extractor |
| Audio                                                      | Hasta 192 kbps | Todas las que ofrezca el extractor |

El backend informa las opciones superiores como metadatos bloqueados, pero solo emite tokens para las
descargables. Vuelve a validar el plan al usar un token y al registrar una descarga. Cambiar el rol en la
base se refleja al siguiente acceso autenticado.

### Errores

`{ "error": { "code": "...", "message": "..." } }`

| Código                 | HTTP | Significado                                                      |
| ---------------------- | ---- | ---------------------------------------------------------------- |
| `INVALID_URL`          | 400  | Enlace mal formado, no https, con credenciales, IP o puerto raro |
| `UNSUPPORTED_PLATFORM` | 400  | Dominio fuera de la allowlist                                    |
| `INVALID_TOKEN`        | 401  | Token inválido o vencido                                         |
| `PRIVATE_CONTENT`      | 403  | Privado / requiere iniciar sesión                                |
| `NOT_AVAILABLE`        | 404  | Eliminado o no existe                                            |
| `PAYLOAD_TOO_LARGE`    | 413  | Cuerpo demasiado grande                                          |
| `DRM_PROTECTED`        | 422  | Contenido con DRM (no se procesa)                                |
| `RATE_LIMITED`         | 429  | Límite por IP o servidor ocupado                                 |
| `RESOLVER_DOWN`        | 502  | El extractor falló (la plataforma cambió o bloqueó al servidor)  |
| `TIMEOUT`              | 504  | El extractor tardó demasiado                                     |

## Correr en local (para probar)

### Variables de entorno

Hay dos archivos `.env` distintos y ambos se ignoran en Git:

- En la raíz del proyecto, `.env` configura la app Expo. Solo debe contener `EXPO_PUBLIC_PROVIDER` (`mock` o `real`) y `EXPO_PUBLIC_RESOLVER_URL`. Las variables `EXPO_PUBLIC_*` se incluyen en el bundle y no deben contener secretos.
- En `backend/.env` se configura el servidor. `APP_SECRET` puede estar vacío en desarrollo (se genera uno temporal); en producción es obligatorio usar un secreto aleatorio de al menos 32 caracteres. `PUBLIC_URL` debe ser la dirección a la que el teléfono puede llegar, porque el backend la usa en los enlaces de descarga. El resto de variables tiene valores predeterminados.
- Para TikTok, completa además las variables `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` y
  `TIKTOK_REDIRECT_URI` con los datos del portal de desarrolladores. No incluyas secretos en la app Expo ni
  los compartas en el chat. La activación depende de la aprobación de TikTok para Login Kit/Data Portability.

Desde PowerShell, en la raíz del proyecto, crea ambos archivos solo si aún no existen:

```powershell
Copy-Item .env.example .env
Copy-Item backend\.env.example backend\.env
```

Para producción, genera un secreto con `openssl rand -hex 32` y coloca únicamente su salida en `APP_SECRET`. No escribas el comando dentro del valor.
En `backend/.env`, configura `POSTGRES_PASSWORD` con un valor hexadecimal aleatorio y haz que
`DATABASE_URL` use las mismas credenciales. Compose reemplaza el host `localhost` por `postgres` dentro
de sus contenedores.

```bash
cd backend
docker compose up --build -d   # inicia PostgreSQL y aplica las migraciones
docker compose run --rm migrate npm run db:seed
```

El usuario administrador inicial es `wynsley@gmail.com`. Configura una contraseña de al menos 10 caracteres en `ADMIN_PASSWORD`
dentro de `backend/.env` antes de ejecutar el seed. La contraseña se guarda como hash scrypt en PostgreSQL;
no la pongas en documentación, en el código ni en variables `EXPO_PUBLIC_*`. El seed puede repetirse
para actualizar las credenciales de esa cuenta.
En Windows, también puedes ejecutar `Set-Location backend; docker compose up --build`.
Compose espera a que PostgreSQL esté saludable, aplica las migraciones versionadas con Prisma y luego
inicia el backend. El volumen `postgres_data` conserva la base al reiniciar.

Sin Docker: instala PostgreSQL, configura `DATABASE_URL`, ejecuta `npm ci`, `npm run db:generate`,
`npm run db:migrate:deploy` y `npm run db:seed`; instala `yt-dlp` y `ffmpeg`, ejecuta `npm run build` y luego
`node --env-file=.env dist/server.js` (Node 20.6+). `npm start` no carga archivos `.env` por sí solo.
Para desarrollar una migración usa `npm run db:migrate:dev`. Tests (usan persistencia simulada, no
necesitan PostgreSQL, `yt-dlp` ni `ffmpeg`): `npm test`.

### Conectar la app

En el `.env` de la raíz, cambia los valores:

```
EXPO_PUBLIC_PROVIDER=real
EXPO_PUBLIC_RESOLVER_URL=http://192.168.1.20:8787
```

Reemplaza `192.168.1.20` por la IP LAN de la PC donde corre el backend y usa esa misma dirección en `PUBLIC_URL` dentro de `backend/.env`. No uses `localhost` desde un teléfono: apuntaría al propio teléfono. Con Expo Go se permite `http://` en desarrollo; para producción usa **HTTPS**.

## Seguridad ya incluida

- Allowlist estricta de dominios, solo https, sin IPs ni puertos (defensa SSRF).
- Identidad por instalación: credencial aleatoria en el teléfono y hash en la tabla de dispositivos.
- Autorización por plan comprobada en el servidor; propiedad de descargas comprobada al actualizarlas.
- Límites de peticiones persistidos con claves HMAC, sin guardar la IP original.
- `provider_logs` almacena solo totales agregados por versión, código y día.
- `yt-dlp` y `ffmpeg` se ejecutan **sin shell**, con argumentos en lista y `--` antes de la URL.
- `ffmpeg` con `-protocol_whitelist https,tls,tcp` y límite de tamaño (`-fs`).
- Tokens firmados y de corta vida; comparación en tiempo constante.
- Límite por IP, tope de descargas y extracciones simultáneas, tiempos máximos.
- Contenedor sin root, sistema de archivos de solo lectura, sin capacidades, con límites de CPU/RAM.
- Logs mínimos: método, ruta (sin token) y estado. **Nunca** enlaces ni IPs.

## Pendiente para la Parte 3 (no está resuelto aquí)

- Rotación/revocación de credenciales de instalación y tokens de acceso de corta vida. Actualmente se usa
  como Bearer la credencial aleatoria persistente en SecureStore; poner Cloudflare/WAF delante del servicio.
- Protección DNS-rebinding con firewall de salida.
- Actualización automática de `yt-dlp` (reconstruir la imagen a diario o semanal).
- **YouTube bloquea con frecuencia las IP de servidores** ("confirma que no eres un bot"). El backend lo
  reporta como `RESOLVER_DOWN`. No se incluye evasión (rotación de IP, cuentas falsas): es la decisión de diseño
  de la Parte 3 y tiene riesgo de hosting y de políticas.
- Política de uso aceptable de cada hosting: algunos prohíben este tipo de servicio.

## Tablas y asignación de roles

El esquema y las migraciones viven en `backend/prisma/`. Prisma implementa las tablas `users`, `devices`,
`downloads`, `jobs`, `rate_limits` y `provider_logs`. Los nombres de columnas se mantienen en `snake_case`;
`auth_token_hash` y las claves HMAC no contienen la credencial original ni la IP.

La cuenta administradora inicial se configura con `ADMIN_EMAIL` y `ADMIN_PASSWORD` en `backend/.env`,
y se crea/actualiza con `npm run db:seed`. La pantalla Ajustes muestra el `userId` de la instalación.
Para asignarle PREMIUM manualmente, conecta un cliente SQL a PostgreSQL y ejecuta:

```sql
UPDATE users SET role = 'PREMIUM' WHERE id = 'USER_ID';
```

Para volver al plan gratuito, usa `role = 'FREE'`. Verifica el cambio con:

```sql
SELECT id, role, status, created_at FROM users WHERE id = 'USER_ID';
```

Protege el acceso directo a la base; no se debe exponer una ruta de administración pública. Los planes y
los roles no implican cobros: la integración de pagos queda fuera del alcance actual.

## Migración del historial a SQLite

Hoy el historial vive en AsyncStorage (zustand persist). Si supera unos miles de registros, migrar a `expo-sqlite`
con una tabla `history(id TEXT PRIMARY KEY, page_url TEXT, platform TEXT, title TEXT, thumbnail TEXT, duration REAL,
quality TEXT, status TEXT, error TEXT, size_bytes INTEGER, created_at INTEGER, asset_id TEXT, file_path TEXT)`
e implementar `addEntry/filterEntries` (en `src/features/history/services/historyPolicy.ts`) como consultas SQL.
El resto de la app no cambia: solo usa el store.
