import { getRuntimeEnv } from '../../../constants/api.constants';
import { api } from '../../../services/api';
import { store } from '../../../store';
import {
  AiopsActionExecutionRequest,
  AiopsActionExecutionResponse,
  AiopsChatMessage,
  AiopsChatResponse,
  AiopsChatSendRequest,
  AiopsIncidentDetailResponse,
  AiopsIncidentListResponse,
  AiopsLiveStepEvent,
  AiopsRcaReport,
  AiopsSentinelLedgerResponse,
  AiopsSentinelStatus,
  AiopsSentinelTickResult,
  AiopsSimulateAlertResponse,
  AiopsSimulatePreset,
  IncidentSeverity,
  IncidentStatus,
} from '../types/aiops.types';

export const aiopsApi = {
  async listIncidents(params?: {
    status?: IncidentStatus;
    severity?: IncidentSeverity;
    serviceName?: string;
    triggerSource?: string;
    search?: string;
    limit?: number;
    page?: number;
  }): Promise<AiopsIncidentListResponse> {
    const response = await api.get<AiopsIncidentListResponse>('/admin/aiops/incidents', {
      params,
    });
    return response.data;
  },

  async getIncidentById(id: string): Promise<AiopsIncidentDetailResponse> {
    const response = await api.get<AiopsIncidentDetailResponse>(`/admin/aiops/incidents/${id}`);
    return response.data;
  },

  async runRcaDiagnosis(incidentId: string): Promise<AiopsRcaReport> {
    const response = await api.post<AiopsRcaReport>(
      `/admin/aiops/incidents/${incidentId}/diagnose`
    );
    return response.data;
  },

  async sendChatMessage(payload: AiopsChatSendRequest): Promise<AiopsChatResponse> {
    const response = await api.post<AiopsChatResponse>('/admin/aiops/chat', payload);
    return response.data;
  },

  async getChatMessages(params?: {
    incidentId?: string;
    limit?: number;
  }): Promise<AiopsChatMessage[]> {
    const response = await api.get<AiopsChatMessage[]>('/admin/aiops/chat/messages', {
      params,
    });
    return response.data;
  },

  async executeRemediationAction(
    payload: AiopsActionExecutionRequest
  ): Promise<AiopsActionExecutionResponse> {
    const response = await api.post<AiopsActionExecutionResponse>(
      '/admin/aiops/actions/execute',
      payload
    );
    return response.data;
  },

  async getSentinelStatus(): Promise<AiopsSentinelStatus> {
    const response = await api.get<AiopsSentinelStatus>('/admin/aiops/sentinel/status');
    return response.data;
  },

  async getSentinelLedger(limit = 40): Promise<AiopsSentinelLedgerResponse> {
    const response = await api.get<AiopsSentinelLedgerResponse>('/admin/aiops/sentinel/ledger', {
      params: { limit },
    });
    return response.data;
  },

  async simulateSentinelAlert(preset: AiopsSimulatePreset): Promise<AiopsSimulateAlertResponse> {
    const response = await api.post<AiopsSimulateAlertResponse>('/admin/aiops/sentinel/simulate', {
      preset,
    });
    return response.data;
  },

  async triggerSentinelTick(): Promise<AiopsSentinelTickResult> {
    const response = await api.post<AiopsSentinelTickResult>('/admin/aiops/sentinel/tick');
    return response.data;
  },

  async streamSentinelTick(
    onStep: (step: AiopsLiveStepEvent) => void
  ): Promise<AiopsSentinelTickResult> {
    const baseUrl = getRuntimeEnv('VITE_API_URL');
    const token = store.getState().auth.token || localStorage.getItem('token') || '';
    const response = await fetch(`${baseUrl}/admin/aiops/sentinel/tick/stream`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'text/event-stream',
      },
    });

    if (!response.ok || !response.body) {
      throw new Error(`Falha ao abrir stream do Sentinela (HTTP ${response.status})`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let tickResult: AiopsSentinelTickResult | null = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';

      for (const block of blocks) {
        const lines = block.split('\n');
        let eventName = 'MESSAGE';
        let dataJson = '';
        for (const line of lines) {
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataJson += line.slice(5).trim();
          }
        }
        if (!dataJson) {
          continue;
        }
        const parsed = JSON.parse(dataJson) as Record<string, unknown>;
        if (eventName === 'STEP') {
          onStep({
            phase: String(parsed.phase ?? 'STEP'),
            actor: String(parsed.actor ?? 'Sentinela'),
            toolName: parsed.toolName ? String(parsed.toolName) : null,
            durationMs: typeof parsed.durationMs === 'number' ? parsed.durationMs : undefined,
            message: String(parsed.message ?? ''),
            timestamp: String(parsed.timestamp ?? new Date().toISOString()),
          });
        } else if (eventName === 'RESULT') {
          tickResult = parsed as unknown as AiopsSentinelTickResult;
        } else if (eventName === 'ERROR') {
          throw new Error(String(parsed.error ?? 'Erro no ciclo Always-On'));
        }
      }
    }

    if (!tickResult) {
      throw new Error('Stream finalizado sem retorno do ciclo');
    }
    return tickResult;
  },
};
