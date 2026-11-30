const DEFAULT_PROMPT =
  'Analiza este PDF y resuelve todos los ejercicios o prácticas paso a paso en español, con código limpio y bien comentado si aplica, en formato Markdown bien estructurado';

const GEMINI_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'];
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const RETRY_DELAYS_MS = [1500, 2500]; // Hasta 3 intentos para el modelo principal
const MAX_INLINE_PDF_BYTES = 20 * 1024 * 1024; // 20 MB límite inline_data de Gemini
const OK_BADGE_DURATION_MS = 4000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Set en memoria para evitar procesar dos veces el mismo downloadItem.id
const processedDownloadIds = new Set();
// Set auxiliar para evitar condiciones de carrera mientras consultamos onChanged
const checkingDownloadIds = new Set();

let activeAnalyses = 0;
let badgeClearTimer = null;

// Inicializar valores por defecto al instalar la extensión
chrome.runtime.onInstalled.addListener(async () => {
  try {
    const existing = await chrome.storage.local.get(['enabled', 'prompt']);
    const defaults = {};
    if (typeof existing.enabled === 'undefined') {
      defaults.enabled = true;
    }
    if (!existing.prompt) {
      defaults.prompt = DEFAULT_PROMPT;
    }
    if (Object.keys(defaults).length > 0) {
      await chrome.storage.local.set(defaults);
    }
    console.log('[AutoPDF2MD] Extensión inicializada correctamente.');
  } catch (error) {
    console.error('[AutoPDF2MD] Error en onInstalled:', error);
  }
});

// --- Helpers de Badge y Estado ---

async function setBadge(text, backgroundColor, textColor = '#FFFFFF') {
  try {
    await chrome.action.setBadgeText({ text });
    if (backgroundColor) {
      await chrome.action.setBadgeBackgroundColor({ color: backgroundColor });
    }
    if (chrome.action.setBadgeTextColor && textColor) {
      await chrome.action.setBadgeTextColor({ color: textColor });
    }
  } catch (error) {
    console.error('[AutoPDF2MD] Error actualizando badge:', error);
  }
}

function clearBadgeTimer() {
  if (badgeClearTimer) {
    clearTimeout(badgeClearTimer);
    badgeClearTimer = null;
  }
}

async function showBadgeAnalyzing() {
  clearBadgeTimer();
  await setBadge('...', '#F59E0B', '#000000');
}

async function showBadgeSuccess() {
  clearBadgeTimer();
  await setBadge('OK', '#16A34A', '#FFFFFF');
  badgeClearTimer = setTimeout(() => {
    if (activeAnalyses === 0) {
      setBadge('', null, null);
    }
    badgeClearTimer = null;
  }, OK_BADGE_DURATION_MS);
}

async function showBadgeError() {
  clearBadgeTimer();
  await setBadge('ERR', '#DC2626', '#FFFFFF');
}

async function saveLastStatus(type, message) {
  try {
    await chrome.storage.local.set({
      lastStatus: {
        type,
        message,
        timestamp: Date.now(),
      },
    });
  } catch (error) {
    console.error('[AutoPDF2MD] No se pudo guardar lastStatus:', error);
  }
}

// --- Detección de PDF ---

function isIgnoredScheme(url) {
  if (!url) return true;
  const lower = url.trim().toLowerCase();
  return lower.startsWith('data:') || lower.startsWith('blob:');
}

function urlEndsWithPdf(url) {
  if (!url) return false;
  const lower = url.trim().toLowerCase();
  if (lower.endsWith('.pdf')) {
    return true;
  }
  try {
    const parsed = new URL(url);
    return parsed.pathname.toLowerCase().endsWith('.pdf');
  } catch {
    return false;
  }
}

function isPdfDownload(downloadItem) {
  const rawUrl = downloadItem.url || '';
  const finalUrl = downloadItem.finalUrl || '';
  const targetUrl = finalUrl || rawUrl;

  // Ignorar data: y blob: para evitar bucles con el .md generado
  if (isIgnoredScheme(rawUrl) || (finalUrl && isIgnoredScheme(finalUrl))) {
    return false;
  }

  // Solo podemos descargar en memoria URLs HTTP/HTTPS
  if (!/^https?:\/\//i.test(targetUrl)) {
    return false;
  }

  const mime = (downloadItem.mime || '').toLowerCase().split(';')[0].trim();
  const filename = (downloadItem.filename || '').toLowerCase();

  return (
    mime === 'application/pdf' ||
    filename.endsWith('.pdf') ||
    urlEndsWithPdf(targetUrl)
  );
}

// --- Validación PDF y conversión Base64 por bloques ---

function hasPdfMagicBytes(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  if (bytes.length < 5) return false;

  // La especificación PDF permite la firma "%PDF-" dentro de los primeros 1024 bytes
  const searchLimit = Math.min(bytes.length - 5, 1024);
  for (let i = 0; i <= searchLimit; i++) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      return true;
    }
  }
  return false;
}

function arrayBufferToBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const chunkSize = 0x8000; // 32 KB por bloque para evitar desbordamiento de pila
  const chunks = [];

  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    chunks.push(String.fromCharCode.apply(null, chunk));
  }

  return btoa(chunks.join(''));
}

// --- Resolución del nombre base del archivo ---

function extractFilenameFromContentDisposition(headerValue) {
  if (!headerValue) return '';

  // RFC 5987: filename*=UTF-8''nombre%20archivo.pdf
  const utf8Match = headerValue.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
  if (utf8Match && utf8Match[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
    } catch {
      return utf8Match[1].trim().replace(/^["']|["']$/g, '');
    }
  }

  // Estándar: filename="archivo.pdf" o filename=archivo.pdf
  const basicMatch = headerValue.match(/filename\s*=\s*(?:"([^"]+)"|([^;\r\n]+))/i);
  if (basicMatch) {
    return (basicMatch[1] || basicMatch[2] || '').trim();
  }

  return '';
}

function sanitizeBaseName(rawName) {
  if (!rawName) return 'documento';

  // Quedarse solo con el nombre final (sin rutas / o \)
  const parts = rawName.split(/[/\\]/).filter(Boolean);
  let name = parts.length > 0 ? parts[parts.length - 1] : rawName;

  try {
    name = decodeURIComponent(name);
  } catch {
    // Mantener tal cual si no está URI-encoded
  }

  // Quitar extensión .pdf (insensible a mayúsculas)
  name = name.replace(/\.pdf$/i, '');

  // Limpiar caracteres no válidos para nombres de archivo en Chrome/SO
  name = name
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim();

  return name || 'documento';
}

async function resolveBaseFilename(downloadItem, response, targetUrl) {
  let candidateName = downloadItem.filename || '';

  // En onCreated, filename suele venir vacío; comprobamos si Chrome ya lo asignó
  if (!candidateName) {
    try {
      const results = await chrome.downloads.search({ id: downloadItem.id });
      if (results && results[0] && results[0].filename) {
        candidateName = results[0].filename;
      }
    } catch (error) {
      console.warn('[AutoPDF2MD] No se pudo consultar el filename actualizado:', error);
    }
  }

  // Intentar cabecera Content-Disposition del fetch
  if (!candidateName && response) {
    candidateName = extractFilenameFromContentDisposition(
      response.headers.get('content-disposition')
    );
  }

  // Fallback a la ruta de la URL
  if (!candidateName && targetUrl) {
    try {
      const parsed = new URL(targetUrl);
      const segments = parsed.pathname.split('/').filter(Boolean);
      if (segments.length > 0) {
        candidateName = segments[segments.length - 1];
      }
    } catch {
      // Ignorar URL malformada
    }
  }

  return sanitizeBaseName(candidateName);
}

// --- Llamada a la API de Gemini (con reintentos y respaldo automático) ---

async function requestGeminiModel(model, payload, apiKey) {
  const endpoint = `${GEMINI_API_BASE}/${model}:generateContent`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    let errorDetail = `${response.status} ${response.statusText}`;
    try {
      const errorJson = await response.json();
      if (errorJson?.error?.message) {
        errorDetail = `${response.status}: ${errorJson.error.message}`;
      }
    } catch {
      const rawText = await response.text().catch(() => '');
      if (rawText) {
        errorDetail = `${response.status}: ${rawText.slice(0, 200)}`;
      }
    }
    const err = new Error(`Error en la API de Gemini [${model}] (${errorDetail})`);
    err.status = response.status;
    throw err;
  }

  const data = await response.json();
  const candidate = data?.candidates?.[0];
  const parts = candidate?.content?.parts;

  if (!Array.isArray(parts) || parts.length === 0) {
    const reason =
      data?.promptFeedback?.blockReason ||
      candidate?.finishReason ||
      'Respuesta vacía';
    throw new Error(`Gemini no devolvió contenido utilizable (${reason}).`);
  }

  const markdown = parts
    .filter((part) => !part.thought && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();

  if (!markdown) {
    throw new Error('Gemini devolvió texto vacío para el PDF.');
  }

  return markdown;
}

async function analyzePdfWithGemini(base64Pdf, prompt, apiKey) {
  const payload = {
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: prompt,
          },
          {
            inline_data: {
              mime_type: 'application/pdf',
              data: base64Pdf,
            },
          },
        ],
      },
    ],
  };

  let lastError = null;

  for (let m = 0; m < GEMINI_MODELS.length; m++) {
    const model = GEMINI_MODELS[m];
    const maxAttempts = m === 0 ? RETRY_DELAYS_MS.length + 1 : 2;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const markdown = await requestGeminiModel(model, payload, apiKey);
        return { markdown, model };
      } catch (error) {
        lastError = error;
        const isRetryable = RETRYABLE_HTTP_STATUSES.has(error.status);

        // Si el error no es temporal ni de modelo no disponible (ej. 401/403 API key inválida), fallar de inmediato
        if (!isRetryable && error.status !== 404) {
          throw error;
        }

        if (isRetryable && attempt < maxAttempts) {
          const delayMs = RETRY_DELAYS_MS[attempt - 1] || 1500;
          console.warn(
            `[AutoPDF2MD] ${model} devolvió HTTP ${error.status} (intento ${attempt}/${maxAttempts}). Reintentando en ${delayMs}ms...`
          );
          await sleep(delayMs);
          continue;
        }

        // Pasar al modelo de respaldo si hay otro disponible
        if (m < GEMINI_MODELS.length - 1) {
          console.warn(
            `[AutoPDF2MD] ${model} no disponible (HTTP ${error.status}). Probando modelo de respaldo: ${GEMINI_MODELS[m + 1]}...`
          );
          break;
        }
      }
    }
  }

  throw lastError || new Error('No se pudo obtener respuesta de la API de Gemini.');
}

// --- Flujo principal de procesamiento ---

async function handlePdfDownload(downloadItem) {
  if (!downloadItem || typeof downloadItem.id === 'undefined') {
    return;
  }

  if (processedDownloadIds.has(downloadItem.id)) {
    return;
  }

  if (!isPdfDownload(downloadItem)) {
    return;
  }

  // Registrar inmediatamente en el Set para evitar duplicados
  processedDownloadIds.add(downloadItem.id);

  // Verificar configuración (interruptor ON y API Key existente)
  const settings = await chrome.storage.local.get({
    enabled: true,
    apiKey: '',
    prompt: DEFAULT_PROMPT,
  });

  if (settings.enabled === false) {
    console.log(
      `[AutoPDF2MD] Descarga #${downloadItem.id} ignorada: extensión en pausa (OFF).`
    );
    return;
  }

  const apiKey = (settings.apiKey || '').trim();
  if (!apiKey) {
    console.warn(
      `[AutoPDF2MD] Descarga #${downloadItem.id} ignorada: no hay Gemini API Key configurada.`
    );
    await saveLastStatus(
      'error',
      'Falta configurar la Gemini API Key en el popup.'
    );
    return;
  }

  const prompt = (settings.prompt || '').trim() || DEFAULT_PROMPT;
  const targetUrl = downloadItem.finalUrl || downloadItem.url;
  const startedAt = Date.now();

  activeAnalyses += 1;
  await showBadgeAnalyzing();

  console.log(
    `[AutoPDF2MD] Analizando PDF (descarga #${downloadItem.id}): ${targetUrl}`
  );

  try {
    // 1. Descargar PDF en memoria usando las cookies de sesión del navegador
    const pdfResponse = await fetch(targetUrl, { credentials: 'include' });
    if (!pdfResponse.ok) {
      throw new Error(
        `No se pudo descargar el PDF en memoria (HTTP ${pdfResponse.status} ${pdfResponse.statusText}).`
      );
    }

    const arrayBuffer = await pdfResponse.arrayBuffer();
    if (arrayBuffer.byteLength === 0) {
      throw new Error('El archivo descargado está vacío (0 bytes).');
    }

    if (arrayBuffer.byteLength > MAX_INLINE_PDF_BYTES) {
      const sizeMb = (arrayBuffer.byteLength / (1024 * 1024)).toFixed(1);
      throw new Error(
        `El PDF pesa ${sizeMb} MB y supera el límite de 20 MB para envío directo.`
      );
    }

    // 2. Validar que el contenido sea un PDF real (%PDF-)
    if (!hasPdfMagicBytes(arrayBuffer)) {
      const contentType = pdfResponse.headers.get('content-type') || 'desconocido';
      throw new Error(
        `La respuesta no es un PDF válido (Content-Type: ${contentType}). Puede requerir inicio de sesión.`
      );
    }

    // 3. Convertir a Base64 en bloques
    const base64Pdf = arrayBufferToBase64(arrayBuffer);

    // 4. Enviar a Gemini (con reintentos y respaldo automático ante picos 503)
    const { markdown, model: usedModel } = await analyzePdfWithGemini(
      base64Pdf,
      prompt,
      apiKey
    );

    // 5. Resolver nombre de salida y descargar el archivo .md
    const baseName = await resolveBaseFilename(downloadItem, pdfResponse, targetUrl);
    const outputFilename = `${baseName}_resuelto.md`;
    const dataUrl = `data:text/markdown;charset=utf-8,${encodeURIComponent(markdown)}`;

    await chrome.downloads.download({
      url: dataUrl,
      filename: outputFilename,
      saveAs: false,
      conflictAction: 'uniquify',
    });

    const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(
      `[AutoPDF2MD] Completado en ${elapsedSeconds}s (${usedModel}) -> ${outputFilename}`
    );

    await saveLastStatus(
      'success',
      `Descargado ${outputFilename} (${elapsedSeconds}s · ${usedModel})`
    );

    activeAnalyses = Math.max(0, activeAnalyses - 1);
    if (activeAnalyses === 0) {
      await showBadgeSuccess();
    }
  } catch (error) {
    console.error(
      `[AutoPDF2MD] Fallo procesando descarga #${downloadItem.id}:`,
      error
    );
    await saveLastStatus(
      'error',
      error instanceof Error ? error.message : String(error)
    );

    activeAnalyses = Math.max(0, activeAnalyses - 1);
    if (activeAnalyses === 0) {
      await showBadgeError();
    }
  }
}

// Evento principal: detectar descargas al instante
chrome.downloads.onCreated.addListener((downloadItem) => {
  handlePdfDownload(downloadItem).catch((error) => {
    console.error('[AutoPDF2MD] Error inesperado en onCreated:', error);
  });
});

// Respaldo: capturar PDFs cuya URL no termina en .pdf y reciben mime/filename al vuelo
chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta || typeof delta.id === 'undefined') return;
  if (!delta.filename && !delta.mime) return;
  if (processedDownloadIds.has(delta.id) || checkingDownloadIds.has(delta.id)) {
    return;
  }

  checkingDownloadIds.add(delta.id);
  try {
    const items = await chrome.downloads.search({ id: delta.id });
    if (items && items[0]) {
      await handlePdfDownload(items[0]);
    }
  } catch (error) {
    console.error('[AutoPDF2MD] Error en respaldo onChanged:', error);
  } finally {
    checkingDownloadIds.delete(delta.id);
  }
});
