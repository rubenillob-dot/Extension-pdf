const DEFAULT_PROMPT =
  'Analiza este PDF y resuelve todos los ejercicios o prácticas paso a paso en español, con código limpio y bien comentado si aplica, en formato Markdown bien estructurado';

const toggleEnabledEl = document.getElementById('toggleEnabled');
const modeBannerEl = document.getElementById('modeBanner');
const modeTextEl = document.getElementById('modeText');
const apiKeyEl = document.getElementById('apiKey');
const toggleVisibilityEl = document.getElementById('toggleVisibility');
const promptEl = document.getElementById('prompt');
const resetPromptEl = document.getElementById('resetPrompt');
const settingsFormEl = document.getElementById('settingsForm');
const feedbackEl = document.getElementById('feedback');
const lastRunEl = document.getElementById('lastRun');

let feedbackTimer = null;

function showFeedback(message, isError = false) {
  feedbackEl.textContent = message;
  feedbackEl.classList.toggle('error', isError);
  if (feedbackTimer) {
    clearTimeout(feedbackTimer);
  }
  feedbackTimer = setTimeout(() => {
    feedbackEl.textContent = '';
    feedbackEl.classList.remove('error');
  }, 3000);
}

function updateModeBanner(enabled) {
  modeBannerEl.classList.toggle('mode-on', enabled);
  modeBannerEl.classList.toggle('mode-off', !enabled);
  modeTextEl.textContent = enabled
    ? 'Análisis automático ACTIVADO'
    : 'Análisis automático PAUSADO';
}

function renderLastStatus(lastStatus) {
  if (!lastStatus || !lastStatus.message) {
    lastRunEl.classList.add('hidden');
    return;
  }

  lastRunEl.classList.remove('hidden', 'is-error', 'is-ok');
  if (lastStatus.type === 'error') {
    lastRunEl.classList.add('is-error');
  } else if (lastStatus.type === 'success') {
    lastRunEl.classList.add('is-ok');
  }

  const time = lastStatus.timestamp
    ? new Date(lastStatus.timestamp).toLocaleTimeString('es-ES', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : '';

  lastRunEl.textContent = time
    ? `[${time}] ${lastStatus.message}`
    : lastStatus.message;
}

async function loadSettings() {
  try {
    const stored = await chrome.storage.local.get({
      enabled: true,
      apiKey: '',
      prompt: DEFAULT_PROMPT,
      lastStatus: null,
    });

    const isEnabled = stored.enabled !== false;
    toggleEnabledEl.checked = isEnabled;
    updateModeBanner(isEnabled);

    apiKeyEl.value = stored.apiKey || '';
    promptEl.value = stored.prompt || DEFAULT_PROMPT;
    renderLastStatus(stored.lastStatus);
  } catch (error) {
    console.error('[AutoPDF2MD] Error cargando configuración:', error);
    showFeedback('No se pudo cargar la configuración.', true);
  }
}

toggleEnabledEl.addEventListener('change', async () => {
  const enabled = toggleEnabledEl.checked;
  updateModeBanner(enabled);
  try {
    await chrome.storage.local.set({ enabled });
    showFeedback(enabled ? 'Extensión activada.' : 'Extensión pausada.');
  } catch (error) {
    console.error('[AutoPDF2MD] Error guardando interruptor:', error);
    showFeedback('Error al guardar el estado.', true);
  }
});

toggleVisibilityEl.addEventListener('click', () => {
  const isPassword = apiKeyEl.type === 'password';
  apiKeyEl.type = isPassword ? 'text' : 'password';
  toggleVisibilityEl.textContent = isPassword ? 'Ocultar' : 'Ver';
});

resetPromptEl.addEventListener('click', () => {
  promptEl.value = DEFAULT_PROMPT;
  showFeedback('Prompt restaurado (pulsa Guardar para aplicar).');
});

settingsFormEl.addEventListener('submit', async (event) => {
  event.preventDefault();

  const apiKey = apiKeyEl.value.trim();
  const prompt = promptEl.value.trim() || DEFAULT_PROMPT;
  const enabled = toggleEnabledEl.checked;

  promptEl.value = prompt;

  try {
    await chrome.storage.local.set({ enabled, apiKey, prompt });
    if (!apiKey) {
      showFeedback('Guardado, pero falta la Gemini API Key.', true);
    } else {
      showFeedback('Configuración guardada correctamente.');
    }
  } catch (error) {
    console.error('[AutoPDF2MD] Error guardando configuración:', error);
    showFeedback('Error al guardar la configuración.', true);
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes.lastStatus) {
    renderLastStatus(changes.lastStatus.newValue);
  }
});

document.addEventListener('DOMContentLoaded', loadSettings);
