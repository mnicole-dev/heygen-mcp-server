#!/usr/bin/env node

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const API_BASE = 'https://api.heygen.com';

function getApiKey(): string {
  const key = process.env['HEYGEN_API_KEY'];
  if (!key) throw new Error('HEYGEN_API_KEY environment variable is required');
  return key;
}

async function heygenFetch(
  path: string,
  options?: RequestInit & { params?: Record<string, string> },
): Promise<Response> {
  const apiKey = getApiKey();
  let url = `${API_BASE}${path}`;
  if (options?.params) {
    const qs = new URLSearchParams(options.params).toString();
    if (qs) url += `?${qs}`;
  }
  const { params: _, ...fetchOptions } = options ?? {};
  return fetch(url, {
    ...fetchOptions,
    headers: {
      'x-api-key': apiKey,
      'Content-Type': 'application/json',
      ...fetchOptions?.headers,
    },
  });
}

interface HeygenEnvelope {
  error: string | null;
  data: unknown;
}

async function parseResponse(resp: Response, action: string): Promise<HeygenEnvelope> {
  const body = await resp.text();
  if (!resp.ok) {
    throw new Error(`${action} failed (${resp.status}): ${body}`);
  }
  try {
    return JSON.parse(body) as HeygenEnvelope;
  } catch {
    throw new Error(`${action}: invalid JSON response: ${body}`);
  }
}

async function callApi(path: string, action: string, options?: RequestInit & { params?: Record<string, string> }): Promise<HeygenEnvelope> {
  const resp = await heygenFetch(path, options);
  const envelope = await parseResponse(resp, action);
  if (envelope.error) {
    throw new Error(`${action} error: ${envelope.error}`);
  }
  return envelope;
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function jsonResult(data: unknown) {
  return textResult(JSON.stringify(data, null, 2));
}

// ── Server ─────────────────────────────────────────────────

const server = new McpServer({
  name: 'heygen-mcp-server',
  version: '1.0.0',
});

// ── 1. Generate Video ──────────────────────────────────────

server.tool(
  'generate-video',
  'Generate an AI avatar video. Returns a video_id — poll get-video-status to check progress.',
  {
    avatarId: z.string().describe('Avatar ID to use (get from list-avatars)'),
    voiceId: z.string().describe('Voice ID to use (get from list-voices)'),
    inputText: z.string().describe('Text the avatar will speak'),
    title: z.string().optional().describe('Optional video title'),
    backgroundType: z
      .enum(['color', 'image', 'video'])
      .optional()
      .default('color')
      .describe('Background type'),
    backgroundColor: z
      .string()
      .optional()
      .default('#ffffff')
      .describe('Background color (hex, used when backgroundType is "color")'),
    backgroundUrl: z
      .string()
      .optional()
      .describe('Background image or video URL (used when backgroundType is "image" or "video")'),
    width: z.number().optional().default(1920).describe('Video width in pixels'),
    height: z.number().optional().default(1080).describe('Video height in pixels'),
    caption: z.boolean().optional().describe('Enable auto-captions'),
    callbackUrl: z.string().optional().describe('Webhook URL to call when video is ready'),
  },
  async (params) => {
    const bgType = params.backgroundType ?? 'color';
    const background: Record<string, string> =
      bgType === 'color'
        ? { type: 'color', value: params.backgroundColor ?? '#ffffff' }
        : { type: bgType, url: params.backgroundUrl ?? '' };

    const body: Record<string, unknown> = {
      video_inputs: [
        {
          character: {
            type: 'avatar',
            avatar_id: params.avatarId,
            avatar_style: 'normal',
          },
          voice: {
            type: 'text',
            voice_id: params.voiceId,
            input_text: params.inputText,
          },
          background,
        },
      ],
      dimension: { width: params.width ?? 1920, height: params.height ?? 1080 },
    };

    if (params.caption !== undefined) body['caption'] = params.caption;
    if (params.title) body['title'] = params.title;
    if (params.callbackUrl) body['callback_id'] = params.callbackUrl;

    const envelope = await callApi('/v2/video/generate', 'generate-video', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    const data = envelope.data as Record<string, unknown>;
    return textResult(
      `Video generation started.\nVideo ID: ${data['video_id']}\n\nUse get-video-status with this ID to check progress.`,
    );
  },
);

// ── 2. Generate Video From Prompt ──────────────────────────

server.tool(
  'generate-video-from-prompt',
  'Generate a video from a plain text prompt using HeyGen Video Agent. Returns a video_id — poll get-video-status to check progress.',
  {
    prompt: z.string().describe('Text prompt describing the video to generate'),
  },
  async (params) => {
    const envelope = await callApi('/v1/video_agent/generate', 'generate-video-from-prompt', {
      method: 'POST',
      body: JSON.stringify({ text: params.prompt }),
    });

    const data = envelope.data as Record<string, unknown>;
    return textResult(
      `Video generation started.\nVideo ID: ${data['video_id']}\n\nUse get-video-status with this ID to check progress.`,
    );
  },
);

// ── 3. Get Video Status ────────────────────────────────────

server.tool(
  'get-video-status',
  'Check the status of a video generation job. Status values: pending, processing, completed, failed.',
  {
    videoId: z.string().describe('Video ID returned by generate-video or generate-video-from-prompt'),
  },
  async (params) => {
    const envelope = await callApi('/v1/video_status.get', 'get-video-status', {
      params: { video_id: params.videoId },
    });

    const data = envelope.data as Record<string, unknown>;
    const lines: string[] = [
      `Video ID: ${data['id'] ?? params.videoId}`,
      `Status: ${data['status']}`,
    ];
    if (data['video_url']) lines.push(`Video URL: ${data['video_url']}`);
    if (data['thumbnail_url']) lines.push(`Thumbnail: ${data['thumbnail_url']}`);
    if (data['duration']) lines.push(`Duration: ${data['duration']}s`);
    if (data['error']) lines.push(`Error: ${data['error']}`);

    return textResult(lines.join('\n'));
  },
);

// ── 4. List Avatars ────────────────────────────────────────

server.tool(
  'list-avatars',
  'List all available avatars (AI avatars and talking photos). Results are limited to the first 50 of each type.',
  {},
  async () => {
    const envelope = await callApi('/v2/avatars', 'list-avatars');

    const data = envelope.data as {
      avatars?: Array<Record<string, unknown>>;
      talking_photos?: Array<Record<string, unknown>>;
    };

    const avatars = (data.avatars ?? []).slice(0, 50);
    const talkingPhotos = (data.talking_photos ?? []).slice(0, 50);

    const lines: string[] = ['## Avatars\n'];
    for (const a of avatars) {
      lines.push(
        `- ${a['avatar_name'] ?? a['name']} | ID: ${a['avatar_id']} | Gender: ${a['gender'] ?? 'n/a'} | Type: ${a['avatar_type'] ?? a['type'] ?? 'avatar'}`,
      );
    }

    if (talkingPhotos.length > 0) {
      lines.push('\n## Talking Photos\n');
      for (const p of talkingPhotos) {
        lines.push(
          `- ${p['talking_photo_name'] ?? p['name']} | ID: ${p['talking_photo_id'] ?? p['avatar_id']} | Type: talking_photo`,
        );
      }
    }

    lines.push(`\nTotal avatars: ${data.avatars?.length ?? 0} | Showing: ${avatars.length}`);
    if (talkingPhotos.length > 0) {
      lines.push(`Total talking photos: ${data.talking_photos?.length ?? 0} | Showing: ${talkingPhotos.length}`);
    }

    return textResult(lines.join('\n'));
  },
);

// ── 5. List Voices ─────────────────────────────────────────

server.tool(
  'list-voices',
  'List available voices for video generation. Results are limited to the first 50.',
  {},
  async () => {
    const envelope = await callApi('/v2/voices', 'list-voices');

    const data = envelope.data as { voices?: Array<Record<string, unknown>> };
    const voices = (data.voices ?? []).slice(0, 50);

    const lines: string[] = ['## Available Voices\n'];
    for (const v of voices) {
      lines.push(
        `- ${v['name']} | ID: ${v['voice_id']} | Language: ${v['language'] ?? 'n/a'} | Gender: ${v['gender'] ?? 'n/a'}`,
      );
    }

    lines.push(`\nTotal voices: ${data.voices?.length ?? 0} | Showing: ${voices.length}`);
    return textResult(lines.join('\n'));
  },
);

// ── 6. List Templates ──────────────────────────────────────

server.tool(
  'list-templates',
  'List all available video templates.',
  {},
  async () => {
    const envelope = await callApi('/v2/templates', 'list-templates');
    return jsonResult(envelope.data);
  },
);

// ── 7. Generate From Template ──────────────────────────────

server.tool(
  'generate-from-template',
  'Generate a video from an existing template. Pass variables as a JSON string. Returns a video_id.',
  {
    templateId: z.string().describe('Template ID (get from list-templates)'),
    variables: z
      .string()
      .describe('Template variables as a JSON string, e.g. {"name":{"name":"name","type":"text","properties":{"content":"Alice"}}}'),
    caption: z.boolean().optional().describe('Enable auto-captions'),
    title: z.string().optional().describe('Optional video title'),
  },
  async (params) => {
    let parsedVariables: unknown;
    try {
      parsedVariables = JSON.parse(params.variables);
    } catch {
      throw new Error('variables must be valid JSON');
    }

    const body: Record<string, unknown> = { variables: parsedVariables };
    if (params.caption !== undefined) body['caption'] = params.caption;
    if (params.title) body['title'] = params.title;

    const envelope = await callApi(
      `/v2/template/${params.templateId}/generate`,
      'generate-from-template',
      { method: 'POST', body: JSON.stringify(body) },
    );

    const data = envelope.data as Record<string, unknown>;
    return textResult(
      `Video generation started from template.\nVideo ID: ${data['video_id']}\n\nUse get-video-status with this ID to check progress.`,
    );
  },
);

// ── 8. Translate Video ─────────────────────────────────────

server.tool(
  'translate-video',
  'Translate a video into another language. Returns a video_translate_id — poll get-translation-status to check progress.',
  {
    videoUrl: z.string().describe('Public URL of the source video to translate'),
    outputLanguage: z
      .string()
      .describe('Target language code (e.g. "es", "fr", "de", "ja", "zh-CN")'),
    title: z.string().optional().describe('Optional title for the translated video'),
    translateAudioOnly: z
      .boolean()
      .optional()
      .describe('Translate audio only without changing lip sync'),
  },
  async (params) => {
    const body: Record<string, unknown> = {
      video_url: params.videoUrl,
      output_language: params.outputLanguage,
    };
    if (params.title) body['title'] = params.title;
    if (params.translateAudioOnly !== undefined)
      body['translate_audio_only'] = params.translateAudioOnly;

    const envelope = await callApi('/v2/video_translate', 'translate-video', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    const data = envelope.data as Record<string, unknown>;
    return textResult(
      `Translation started.\nTranslation ID: ${data['video_translate_id']}\n\nUse get-translation-status with this ID to check progress.`,
    );
  },
);

// ── 9. Get Translation Status ──────────────────────────────

server.tool(
  'get-translation-status',
  'Check the status of a video translation job.',
  {
    videoTranslateId: z
      .string()
      .describe('Translation ID returned by translate-video'),
  },
  async (params) => {
    const envelope = await callApi(
      `/v2/video_translate/${params.videoTranslateId}`,
      'get-translation-status',
    );

    const data = envelope.data as Record<string, unknown>;
    const lines: string[] = [
      `Translation ID: ${params.videoTranslateId}`,
      `Status: ${data['status']}`,
    ];
    if (data['url']) lines.push(`Video URL: ${data['url']}`);
    if (data['output_language']) lines.push(`Output Language: ${data['output_language']}`);

    return textResult(lines.join('\n'));
  },
);

// ── 10. List Assets ────────────────────────────────────────

server.tool(
  'list-assets',
  'List video assets in your HeyGen account.',
  {
    limit: z.number().optional().default(100).describe('Maximum number of assets to return'),
    folderId: z.string().optional().describe('Filter assets by folder ID'),
  },
  async (params) => {
    const queryParams: Record<string, string> = {
      limit: String(params.limit ?? 100),
    };
    if (params.folderId) queryParams['folder_id'] = params.folderId;

    const envelope = await callApi('/v1/asset/list', 'list-assets', { params: queryParams });
    const data = envelope.data as { assets?: unknown[]; total?: number };

    const lines: string[] = [`Total assets: ${data.total ?? 'unknown'}\n`];
    lines.push(JSON.stringify(data.assets ?? [], null, 2));
    return textResult(lines.join('\n'));
  },
);

// ── 11. Delete Asset ───────────────────────────────────────

server.tool(
  'delete-asset',
  'Delete an asset from your HeyGen account.',
  {
    assetId: z.string().describe('Asset ID to delete'),
  },
  async (params) => {
    const envelope = await callApi(`/v1/asset/${params.assetId}/delete`, 'delete-asset', {
      method: 'POST',
    });
    return textResult(`Asset ${params.assetId} deleted successfully.\n${JSON.stringify(envelope.data, null, 2)}`);
  },
);

// ── 12. Generate Photo Avatar ──────────────────────────────

server.tool(
  'generate-photo-avatar',
  'Generate an AI photo avatar using HeyGen Photo Avatar API. Returns a generation_id.',
  {
    name: z.string().describe('Name for the avatar'),
    gender: z
      .enum(['Woman', 'Man', 'Unspecified'])
      .describe('Gender of the avatar'),
    age: z
      .enum(['Young Adult', 'Early Middle Age', 'Late Middle Age', 'Senior', 'Unspecified'])
      .describe('Age range of the avatar'),
    ethnicity: z.string().describe('Ethnicity description (e.g. "East Asian", "Caucasian")'),
    orientation: z
      .enum(['square', 'horizontal', 'vertical'])
      .describe('Image orientation'),
    pose: z
      .enum(['half_body', 'close_up', 'full_body'])
      .describe('Avatar pose'),
    style: z
      .enum(['Realistic', 'Pixar', 'Cinematic', 'Vintage', 'Noir', 'Cyberpunk', 'Unspecified'])
      .describe('Visual style of the avatar'),
    appearance: z
      .string()
      .max(1000)
      .describe('Detailed appearance description (max 1000 characters)'),
  },
  async (params) => {
    const body = {
      name: params.name,
      gender: params.gender,
      age: params.age,
      ethnicity: params.ethnicity,
      orientation: params.orientation,
      pose: params.pose,
      style: params.style,
      appearance: params.appearance,
    };

    const envelope = await callApi(
      '/v2/photo_avatar/photo/generate',
      'generate-photo-avatar',
      { method: 'POST', body: JSON.stringify(body) },
    );

    const data = envelope.data as Record<string, unknown>;
    return textResult(
      `Photo avatar generation started.\nGeneration ID: ${data['generation_id']}\n\nCheck the HeyGen dashboard to see the result when ready.`,
    );
  },
);

// ── 13. List Webhooks ──────────────────────────────────────

server.tool(
  'list-webhooks',
  'List all webhook endpoints configured in your HeyGen account.',
  {},
  async () => {
    const envelope = await callApi('/v1/webhook/endpoint.list', 'list-webhooks');
    return jsonResult(envelope.data);
  },
);

// ── 14. Create Webhook ─────────────────────────────────────

server.tool(
  'create-webhook',
  'Create a new webhook endpoint to receive HeyGen event notifications.',
  {
    url: z.string().describe('HTTPS URL that will receive webhook POST requests'),
    events: z
      .array(z.string())
      .optional()
      .describe('Event types to subscribe to (e.g. ["avatar_video.success", "avatar_video.fail"])'),
  },
  async (params) => {
    const body: Record<string, unknown> = { url: params.url };
    if (params.events && params.events.length > 0) body['events'] = params.events;

    const envelope = await callApi('/v1/webhook/endpoint.add', 'create-webhook', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    return textResult(`Webhook created successfully.\n${JSON.stringify(envelope.data, null, 2)}`);
  },
);

// ── 15. Delete Webhook ─────────────────────────────────────

server.tool(
  'delete-webhook',
  'Delete a webhook endpoint by its ID.',
  {
    endpointId: z.string().describe('Webhook endpoint ID to delete'),
  },
  async (params) => {
    const envelope = await callApi('/v1/webhook/endpoint.delete', 'delete-webhook', {
      method: 'DELETE',
      params: { endpoint_id: params.endpointId },
    });

    return textResult(`Webhook ${params.endpointId} deleted successfully.\n${JSON.stringify(envelope.data, null, 2)}`);
  },
);

// ── Bootstrap ───────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
