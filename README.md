# AutoPDF2MD

Extensión de navegador (Manifest V3) que detecta automáticamente cualquier descarga de un archivo PDF, lo analiza al instante con **Gemini (`gemini-2.5-flash`)** y descarga automáticamente la resolución en formato Markdown (`<nombre_original>_resuelto.md`).

## Estructura del proyecto

- `manifest.json` — Configuración Manifest V3 y permisos (`downloads`, `storage`, `<all_urls>`).
- `background.js` — Service worker que escucha `chrome.downloads.onCreated`, descarga el PDF en memoria con cookies de sesión, lo envía a Gemini y descarga el `.md`.
- `popup.html`, `popup.css`, `popup.js` — Popup para activar/pausar la extensión, guardar la Gemini API Key y personalizar el prompt.
- `icons/` — Iconos de la extensión (`16x16`, `48x48`, `128x128`).

## Instalación en modo desarrollador (Chrome / Brave / Edge)

1. Abre `chrome://extensions/` (o `edge://extensions/` / `brave://extensions/`) en tu navegador.
2. Activa el interruptor **Modo de desarrollador** en la esquina superior derecha.
3. Haz clic en **Cargar descomprimida** (*Load unpacked*).
4. Selecciona la carpeta raíz de este proyecto (`Extension-pdf`).
5. Fija el icono de **AutoPDF2MD** en la barra de extensiones para ver el estado en el badge.

## Configuración y uso

1. Haz clic en el icono de **AutoPDF2MD**.
2. Introduce tu **Gemini API Key** (puedes obtenerla en [Google AI Studio](https://aistudio.google.com/apikey)) y pulsa **Guardar configuración**.
3. Opcionalmente edita el prompt de resolución o usa el interruptor **ON/OFF** para pausar el análisis cuando descargues PDFs personales.
4. Descarga cualquier PDF:
   - **`...` (amarillo)**: descargando en memoria y analizando con Gemini.
   - **`OK` (verde, 4 s)**: archivo `<nombre_original>_resuelto.md` descargado automáticamente.
   - **`ERR` (rojo)**: ocurrió un error (revisa el popup o la consola del Service Worker en `chrome://extensions/` → *Inspeccionar vistas: service worker*).
