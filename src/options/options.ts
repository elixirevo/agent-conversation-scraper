import { getSettings, saveSettings, type Settings } from '../lib/settings.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

async function load(): Promise<void> {
  const s = await getSettings();
  ($('folder') as HTMLInputElement).value = s.folder;
  ($('saveJson') as HTMLInputElement).checked = s.saveJson;
  ($('saveMarkdown') as HTMLInputElement).checked = s.saveMarkdown;
  ($('zip') as HTMLInputElement).checked = s.zip;
  ($('saveAssets') as HTMLInputElement).checked = s.saveAssets;
  ($('maxAssetMb') as HTMLInputElement).value = String(s.maxAssetMb);
  ($('p-chatgpt') as HTMLInputElement).checked = s.providers.chatgpt;
  ($('p-claude') as HTMLInputElement).checked = s.providers.claude;
  ($('p-gemini') as HTMLInputElement).checked = s.providers.gemini;
  ($('p-grok') as HTMLInputElement).checked = s.providers.grok;
  ($('p-manus') as HTMLInputElement).checked = s.providers.manus;
  ($('p-perplexity') as HTMLInputElement).checked = s.providers.perplexity;
  ($('bulkDelayMs') as HTMLInputElement).value = String(s.bulkDelayMs);
}

$('save').addEventListener('click', async () => {
  const folder = ($('folder') as HTMLInputElement).value.trim().replace(/^\/+|\/+$/g, '') || 'agent-conversations';
  const settings: Settings = {
    folder,
    saveJson: ($('saveJson') as HTMLInputElement).checked,
    saveMarkdown: ($('saveMarkdown') as HTMLInputElement).checked,
    zip: ($('zip') as HTMLInputElement).checked,
    saveAssets: ($('saveAssets') as HTMLInputElement).checked,
    maxAssetMb: Math.max(1, Number(($('maxAssetMb') as HTMLInputElement).value) || 25),
    providers: {
      perplexity: ($('p-perplexity') as HTMLInputElement).checked,
      manus: ($('p-manus') as HTMLInputElement).checked,
      grok: ($('p-grok') as HTMLInputElement).checked,
      chatgpt: ($('p-chatgpt') as HTMLInputElement).checked,
      claude: ($('p-claude') as HTMLInputElement).checked,
      gemini: ($('p-gemini') as HTMLInputElement).checked,
    },
    bulkDelayMs: Math.max(0, Number(($('bulkDelayMs') as HTMLInputElement).value) || 0),
  };
  await saveSettings(settings);
  const saved = $('saved');
  saved.hidden = false;
  setTimeout(() => (saved.hidden = true), 1500);
});

load();
