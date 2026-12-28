# Puente WhatsApp QR para Odoo 17 (`pos_encargos`)

Servicio Node.js local basado en [`@whiskeysockets/baileys`](https://github.com/WhiskeySockets/Baileys) v7 que conecta el módulo **`pos_encargos`** de Odoo 17 Community con WhatsApp mediante código QR, sin exponer credenciales en el repositorio.

## Características
- **Panel web QR (`http://127.0.0.1:8078`)** con marca y logotipo configurables por empresa (`companyName` y `companyLogo`).
- **4 menús interactivos (`MENU_SPECS`):**
  - `complete` — `1` Enterado · `0` Hablar con vendedor
  - `partial` — `1` Reencargar faltante · `2` Cerrar con lo recibido · `3` Devolución / Vale · `0` Hablar con vendedor
  - `missing` — `1` Volver a encargar · `2` Devolución / Vale · `0` Hablar con vendedor
  - `wrong_item` — `1` Reencargar correcta · `2` Devolución / Vale · `0` Hablar con vendedor
- **Autenticación Bearer** compartida entre Odoo y el puente en `/send` y `/pos_encargos/whatsapp/qr_reply`.
- **Protección anti-spam:** cooldown de 5 minutos (`MENU_RESEND_COOLDOWN_MS`) y cola persistente en `pending_menus.json`.

## Endpoints
| Método | Ruta | Descripción |
|---|---|---|
| `GET` | `/` | Panel web de vinculación QR y actividad (`dashboard.html`) |
| `GET` | `/status` | Estado de sesión Baileys, QR en base64, logs y datos de empresa |
| `GET` | `/company-logo` | Logotipo local configurado en `companyLogo` (opcional) |
| `POST` | `/send` | Envía notificación + menú numerado (requiere `Authorization: Bearer`) |
| `POST` | `/test-send` | Envía un mensaje de prueba desde el panel |
| `POST` | `/logout` | Cierra la sesión actual de WhatsApp y genera un nuevo QR |

## Instalación rápida
```bash
npm install
cp config.example.json config.json
# Edita config.json: apiToken, odooUrl, companyName y companyLogo
npm start
```

### Personalizar nombre y logotipo de tu empresa
En `config.json`:
- **`companyName`**: texto mostrado en el encabezado, título del navegador, sesión de WhatsApp y mensajes de prueba.
- **`companyLogo`**: acepta **una URL `https://...`**, una ruta local relativa (ej. `"./logo.png"`) o vacío `""`. Si se deja vacío y existe un archivo `logo.png`, `logo.svg`, `logo.webp` o `logo.jpg` junto a `index.mjs`, se sirve automáticamente.

## Licencia
LGPL-3.0 — Desarrollado por **JDA SOLUTIONS**.
