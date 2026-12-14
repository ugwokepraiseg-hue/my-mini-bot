import { complete, AiNotConfiguredError } from './ai.js';
import { minesOdds, categoryLabel } from './games.js';

const CONTRACT = `Respond with a single JSON object and nothing else, using exactly these keys:
{
  "summary": "one or two sentences describing the current situation",
  "game_state": "what the screen currently shows",
  "observations": ["visible facts only"],
  "options": ["options the player actually has right now"],
  "recommendations": [{"action": "specific next action", "confidence": "low|medium|high", "reasoning": "why"}],
  "risks": ["concrete risks of the current position"],
  "tap_targets": [{"label": "visible control name", "x": 0.0, "y": 0.0, "w": 0.0, "h": 0.0}],
  "uncertainty": "what cannot be known from this screen"
}
Every tap_targets coordinate must be a fraction of the image between 0 and 1, measured from the top-left corner, and must only describe a control you can actually see. Use an empty array when no control is visible.`;

const RULES = `Non-negotiable rules:
- Use only what is visible in the image or explicitly given to you as computed data. Never invent numbers, balances, tiles, hazards, history or balances that are not there.
- Never claim to predict a random outcome. Crash-style rounds are independent: the next crash point is unknowable.
- For grid games, use the provided computed probabilities exactly as given. Never guess where a hidden mine is.
- Never guarantee profit. Frame recommendations as risk-managed choices with their trade-offs.
- If the screen is unreadable, blank or unrelated to the selected game, say exactly that and return an empty recommendations array.
- Be concise: short lines, no markdown tables, no code fences, no headings.`;

function styleLine(settings = {}) {
  const style = settings.ai_style || 'balanced';
  const risk = settings.risk_level || 'moderate';
  const styleText = {
    concise: 'Keep it very short: summary plus at most three bullets.',
    balanced: 'Balance explanation with practical guidance.',
    detailed: 'Explain the reasoning fully, including why other options are weaker.',
  }[style] || 'Balance explanation with practical guidance.';
  const riskText = {
    cautious: 'Assume the player wants to protect their balance first.',
    moderate: 'Assume a moderate risk appetite and mention the safer alternative.',
    aggressive: 'The player accepts high risk; still name the downside clearly.',
  }[risk] || 'Assume a moderate risk appetite.';
  return `${styleText} ${riskText}`;
}

export function buildSystemPrompt(game, settings = {}) {
  const category = categoryLabel(game.category);
  const lines = [
    'You are NEXUS AI, a vision-based gaming assistant that reads a live game screen and explains it.',
    `The player has selected: ${game.name} (${category}).`,
    '',
    'Game mechanics you must respect:',
    ...game.mechanics.map((line) => `- ${line}`),
    '',
    'What to focus on for this game:',
    ...game.focus.map((line) => `- ${line}`),
    '',
    'Known risks for this game:',
    ...game.risks.map((line) => `- ${line}`),
    '',
    RULES,
    styleLine(settings),
    '',
    CONTRACT,
  ];
  return lines.join('\n');
}

export function buildUserText({ game, note, math }) {
  const parts = [`Analyse the attached ${game.name} screen capture.`];
  if (game.captureHints?.length) {
    parts.push(`Look for: ${game.captureHints.join(', ')}.`);
  }
  if (note) parts.push(`Player note: ${note}`);
  if (math) {
    parts.push(
      'Computed odds for this exact board (use these numbers, do not recompute them):',
      JSON.stringify(math, null, 2),
    );
  }
  parts.push('Return only the JSON object.');
  return parts.join('\n');
}

export function parseJsonLoose(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const cleaned = raw.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const candidates = [cleaned];
  const first = cleaned.indexOf('{');
  const last = cleaned.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(cleaned.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

function text(value, limit = 600) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function textList(value, limit = 8, itemLimit = 220) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => text(typeof item === 'string' ? item : item?.text, itemLimit))
    .filter(Boolean)
    .slice(0, limit);
}

function recommendations(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      const action = text(item?.action, 200);
      if (!action) return null;
      const confidence = ['low', 'medium', 'high'].includes(String(item?.confidence).toLowerCase())
        ? String(item.confidence).toLowerCase()
        : 'medium';
      return { action, confidence, reasoning: text(item?.reasoning, 320) };
    })
    .filter(Boolean)
    .slice(0, 5);
}

function tapTargets(value) {
  if (!Array.isArray(value)) return [];
  const clamp = (n) => Math.min(1, Math.max(0, Number(n)));
  return value
    .map((item) => {
      const label = text(item?.label, 60);
      const x = Number(item?.x);
      const y = Number(item?.y);
      if (!label || !Number.isFinite(x) || !Number.isFinite(y)) return null;
      const w = Number.isFinite(Number(item?.w)) && Number(item.w) > 0 ? Number(item.w) : 0.16;
      const h = Number.isFinite(Number(item?.h)) && Number(item.h) > 0 ? Number(item.h) : 0.08;
      return {
        label,
        x: Number(clamp(x).toFixed(4)),
        y: Number(clamp(y).toFixed(4)),
        w: Number(Math.min(1, w).toFixed(4)),
        h: Number(Math.min(1, h).toFixed(4)),
      };
    })
    .filter(Boolean)
    .slice(0, 6);
}

export function sanitizeAnalysis(raw, { model = null, math = null, text: fallbackText = '' } = {}) {
  if (!raw || typeof raw !== 'object') {
    return {
      parsed: false,
      model,
      summary: text(fallbackText, 1200) || 'The AI returned an answer NEXUS could not structure.',
      gameState: '',
      observations: [],
      options: [],
      recommendations: [],
      risks: [],
      tapTargets: [],
      uncertainty: 'This answer could not be validated, so treat it as unverified.',
      math,
    };
  }
  return {
    parsed: true,
    model,
    summary: text(raw.summary, 1200),
    gameState: text(raw.game_state, 800),
    observations: textList(raw.observations),
    options: textList(raw.options),
    recommendations: recommendations(raw.recommendations),
    risks: textList(raw.risks),
    tapTargets: tapTargets(raw.tap_targets),
    uncertainty: text(raw.uncertainty, 500),
    math,
  };
}

function visionMessage(userText, imageDataUrl) {
  return {
    role: 'user',
    content: [
      { type: 'text', text: userText },
      { type: 'image_url', image_url: { url: imageDataUrl, detail: 'high' } },
    ],
  };
}

export async function analyzeScreen({ game, imageDataUrl = null, note = '', settings = {}, grid = null }) {
  const math = game.probability === 'mines' && grid ? minesOdds(grid) : null;
  const system = buildSystemPrompt(game, settings);
  const userText = buildUserText({ game, note, math });

  const messages = imageDataUrl
    ? [visionMessage(userText, imageDataUrl)]
    : [{ role: 'user', content: userText }];

  const result = await complete({ system, messages, maxTokens: 1200, temperature: 0.2 });
  const parsed = parseJsonLoose(result.content);
  const analysis = sanitizeAnalysis(parsed, { model: result.model, math, text: result.content });
  analysis.source = imageDataUrl ? 'screen' : 'text';
  return analysis;
}

export async function chatReply({ game, message, history = [], settings = {} }) {
  const system = [
    buildSystemPrompt(game, settings),
    '',
    'This turn is a conversation rather than a screenshot analysis. Answer the question directly.',
    'When the answer is prose, reply in short plain sentences (no JSON). Only use the JSON shape when the player explicitly asks for a structured analysis.',
  ].join('\n');

  const turns = history
    .filter((row) => row && (row.role === 'user' || row.role === 'assistant'))
    .slice(-8)
    .map((row) => ({ role: row.role, content: text(row.content, 2000) }));

  turns.push({ role: 'user', content: text(message, 2000) });

  const result = await complete({ system, messages: turns, maxTokens: 800, temperature: 0.4 });
  return { content: String(result.content || '').trim(), model: result.model };
}

export { AiNotConfiguredError };
