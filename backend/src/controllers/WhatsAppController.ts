import { Request, Response } from 'express';
import { pool, isDbConnected } from '../config/db';
import { config } from '../config/env';
import { metaWhatsAppService } from '../services/MetaWhatsAppService';
import { twilioWhatsAppService } from '../services/TwilioWhatsAppService';
import { baileysWhatsAppService } from '../services/BaileysWhatsAppService';
import { chatbotService } from '../services/ChatbotService';
import { memoryStore } from '../services/MemoryStore';

function mascarar(valor?: string | null): string {
  if (!valor) return '—';
  if (valor.length <= 8) return '•'.repeat(valor.length);
  return valor.slice(0, 4) + '•'.repeat(valor.length - 8) + valor.slice(-4);
}

export class WhatsAppController {
  async obterPainel(req: Request, res: Response) {
    try {
      if (!isDbConnected) {
        return res.json({
          sucesso: true,
          painel: memoryStore.obterPainelWhatsApp(config.port)
        });
      }
      const usaMeta = config.whatsapp.provedor.toLowerCase() === 'meta';
      const service = usaMeta ? metaWhatsAppService : twilioWhatsAppService;

      const rotaWebhook = usaMeta ? '/api/whatsapp/meta' : '/api/whatsapp/webhook';
      const host = req.get('host') || `localhost:${config.port}`;
      const scheme = req.protocol;

      const baseUrl = config.whatsapp.urlPublica
        ? config.whatsapp.urlPublica.replace(/\/+$/, '')
        : `${scheme}://${host}${rotaWebhook}`;

      const urlWebhook = baseUrl;
      const urlStatus = baseUrl.replace('/webhook', '/status');
      const ehLocalhost = urlWebhook.includes('localhost') || urlWebhook.includes('127.0.0.1');

      // Métricas e estatísticas
      const totalConvRes = await pool.query('SELECT COUNT(*) as c FROM "Conversas"');
      const totalConversas = parseInt(totalConvRes.rows[0].c, 10);

      const ativasRes = await pool.query('SELECT COUNT(*) as c FROM "Conversas" WHERE "Finalizada" = false');
      const conversasAtivas = parseInt(ativasRes.rows[0].c, 10);

      const msgCountRes = await pool.query('SELECT COUNT(*) as c FROM "HistoricoMensagens"');
      const mensagensTrocadas = parseInt(msgCountRes.rows[0].c, 10);

      // Conversas recentes (ordenadas da mais recente para a mais antiga, com nome, canal e última mensagem)
      const convListRes = await pool.query(`
        SELECT 
          c."Id" as id,
          c."Protocolo" as protocolo,
          COALESCE(c."TelefoneUsuario", '') as telefone,
          c."SessionId" as "sessionId",
          c."NomeContato" as "nomeContato",
          c."NomeVisitante" as "nomeVisitante",
          COALESCE(c."Canal", 'whatsapp') as canal,
          COALESCE(f."Nome", '—') as "fluxoNome",
          COALESCE(m."Conteudo", '—') as "passoAtual",
          c."Finalizada" as finalizada,
          COALESCE(c."EmAtendimentoHumano", false) as "emAtendimentoHumano",
          COALESCE(h.total, 0) as "totalMensagens",
          ult."Conteudo" as "ultimaMensagem",
          c."DataUltimaInteracao" as "dataUltimaInteracao"
        FROM "Conversas" c
        LEFT JOIN "Fluxos" f ON f."Id" = c."FluxoId"
        LEFT JOIN "FluxoMensagens" fm ON fm."Id" = c."FluxoMensagemAtualId"
        LEFT JOIN "Mensagens" m ON m."Id" = fm."MensagemId"
        LEFT JOIN (
          SELECT "ConversaId", COUNT(*) as total 
          FROM "HistoricoMensagens" 
          GROUP BY "ConversaId"
        ) h ON h."ConversaId" = c."Id"
        LEFT JOIN LATERAL (
          SELECT hm."Conteudo"
          FROM "HistoricoMensagens" hm
          WHERE hm."ConversaId" = c."Id"
          ORDER BY hm."Id" DESC
          LIMIT 1
        ) ult ON true
        ORDER BY c."DataUltimaInteracao" DESC
        LIMIT 40
      `);

      const fluxosRes = await pool.query('SELECT "Id" as id, "Nome" as nome, COALESCE("Canal", \'whatsapp\') as canal, "Status" as status, "EhPadrao" as "ehPadrao" FROM "Fluxos" ORDER BY "Nome" ASC');
      const fluxoPadrao = fluxosRes.rows.find(f => f.canal === 'whatsapp' && f.ehPadrao) || fluxosRes.rows.find(f => f.ehPadrao) || null;

      const contaOriginal = usaMeta ? config.whatsapp.meta.phoneNumberId : config.whatsapp.twilio.accountSid;

      return res.json({
        sucesso: true,
        painel: {
          configurado: service.estaConfigurado,
          provedor: config.whatsapp.provedor,
          usaMeta,
          numeroRemetente: service.numeroRemetente,
          contaMascarada: mascarar(contaOriginal),
          verifyToken: config.whatsapp.meta.verifyToken,
          validacaoAssinatura: config.whatsapp.validarAssinatura,
          urlWebhook,
          urlStatus,
          ehLocalhost,
          portaLocal: String(config.port),
          fluxos: fluxosRes.rows,
          fluxoPadrao,
          totalConversas,
          conversasAtivas,
          mensagensTrocadas,
          conversas: convListRes.rows.map(r => ({
            ...r,
            totalMensagens: parseInt(r.totalMensagens, 10)
          }))
        }
      });
    } catch (err: any) {
      console.error('Erro ao obter painel do WhatsApp:', err);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  }

  async enviarTeste(req: Request, res: Response) {
    try {
      const { telefone, mensagem } = req.body;
      const usaMeta = config.whatsapp.provedor.toLowerCase() === 'meta';
      const service = usaMeta ? metaWhatsAppService : twilioWhatsAppService;

      const resultado = await service.enviarMensagem(
        telefone,
        mensagem || 'Teste de conexão do chatbot ✅'
      );

      return res.json(resultado);
    } catch (err: any) {
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  }

  async obterHistorico(req: Request, res: Response) {
    try {
      const conversaId = parseInt(String(req.params.id), 10);
      if (!isDbConnected) {
        const hist = memoryStore.obterHistoricoConversa(conversaId);
        if (!hist) {
          return res.status(404).json({ sucesso: false, erro: 'Conversa não encontrada.' });
        }
        return res.json({ sucesso: true, ...hist });
      }

      const convRes = await pool.query(
        'SELECT "Protocolo" as protocolo, COALESCE("TelefoneUsuario", \'\') as telefone, "SessionId" as "sessionId", "NomeContato" as contato, "NomeVisitante" as "nomeVisitante", COALESCE("Canal", \'whatsapp\') as canal, COALESCE("EmAtendimentoHumano", false) as "emAtendimentoHumano" FROM "Conversas" WHERE "Id" = $1',
        [conversaId]
      );
      if (convRes.rowCount === 0) {
        return res.status(404).json({ sucesso: false, erro: 'Conversa não encontrada.' });
      }

      const c = convRes.rows[0];
      const histRes = await pool.query(
        'SELECT "Direcao" as direcao, COALESCE("Remetente", CASE WHEN "Direcao" = \'entrada\' THEN \'visitante\' ELSE \'bot\' END) as remetente, "Conteudo" as conteudo, "DataEnvio" as data FROM "HistoricoMensagens" WHERE "ConversaId" = $1 ORDER BY "Id" ASC',
        [conversaId]
      );

      const msgs = histRes.rows.map(m => {
        const d = new Date(m.data);
        const dataStr = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        return {
          direcao: m.direcao,
          remetente: m.remetente,
          conteudo: m.conteudo,
          data: dataStr
        };
      });

      return res.json({
        sucesso: true,
        id: conversaId,
        protocolo: c.protocolo,
        telefone: c.telefone,
        sessionId: c.sessionId,
        contato: c.nomeVisitante || c.contato,
        nomeVisitante: c.nomeVisitante,
        canal: c.canal,
        emAtendimentoHumano: c.emAtendimentoHumano,
        mensagens: msgs
      });
    } catch (err: any) {
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  }

  async alternarAtendimento(req: Request, res: Response) {
    try {
      const conversaId = parseInt(String(req.params.id), 10);
      const { emAtendimentoHumano, avisarCidadao } = req.body;

      let conv: any = null;
      if (!isDbConnected) {
        const alt = memoryStore.alternarAtendimentoHumano(conversaId, Boolean(emAtendimentoHumano));
        conv = alt.conversa;
      } else {
        await pool.query(
          'UPDATE "Conversas" SET "EmAtendimentoHumano" = $1, "DataUltimaInteracao" = NOW() WHERE "Id" = $2',
          [Boolean(emAtendimentoHumano), conversaId]
        );
        const cRes = await pool.query('SELECT * FROM "Conversas" WHERE "Id" = $1', [conversaId]);
        conv = cRes.rows[0];
      }

      if (!conv) {
        return res.status(404).json({ sucesso: false, erro: 'Conversa não encontrada.' });
      }

      // Se o atendente religou o robô e avisarCidadao não for falso, envia aviso
      if (!emAtendimentoHumano && avisarCidadao !== false) {
        const msgAviso = '🤖 *Atendimento Humano Finalizado*\n\nO assistente virtual do PET-Saúde de Piraí foi reativado. Como podemos te ajudar? Digite *menu* a qualquer momento para ver as opções.';
        const canalConv = (conv.Canal || conv.canal || 'whatsapp').toLowerCase();
        if (canalConv === 'site' || canalConv === 'web' || canalConv === 'simulador') {
          if (!isDbConnected) {
            memoryStore.registrarHistorico(conversaId, 'saida', msgAviso, undefined, 'bot');
          } else {
            await chatbotService.registrarHistorico(conversaId, 'saida', msgAviso, undefined, 'bot');
          }
        } else {
          const destino = conv.jidOriginal || conv.JidOriginal || conv.telefone || conv.TelefoneUsuario;
          if (baileysWhatsAppService.estaConectado) {
            await baileysWhatsAppService.enviarMensagem(destino, msgAviso);
          }
          await chatbotService.registrarMensagemAtendente(destino, msgAviso);
        }
      }

      return res.json({
        sucesso: true,
        emAtendimentoHumano: Boolean(emAtendimentoHumano),
        mensagem: emAtendimentoHumano ? 'Robô pausado. Atendimento humano ativado.' : 'Robô reativado com sucesso.'
      });
    } catch (err: any) {
      console.error('Erro ao alternar atendimento:', err);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  }

  async responderComoAtendente(req: Request, res: Response) {
    try {
      const conversaId = parseInt(String(req.params.id), 10);
      const { mensagem } = req.body;
      const texto = (mensagem || '').toString().trim();

      if (!texto) {
        return res.status(400).json({ sucesso: false, erro: 'Mensagem não pode ser vazia.' });
      }

      let conv: any = null;
      if (!isDbConnected) {
        conv = memoryStore.obterConversa(conversaId);
        if (conv) {
          conv.emAtendimentoHumano = true; // Garante que o robô continue pausado enquanto o atendente conversa
          conv.dataUltimaInteracao = new Date().toISOString();
          memoryStore.registrarHistorico(conversaId, 'saida', texto, undefined, 'funcionario');
        }
      } else {
        const cRes = await pool.query('SELECT *, "JidOriginal" as "jidOriginal" FROM "Conversas" WHERE "Id" = $1', [conversaId]);
        conv = cRes.rows[0];
        if (conv) {
          await pool.query('UPDATE "Conversas" SET "EmAtendimentoHumano" = true, "DataUltimaInteracao" = NOW() WHERE "Id" = $1', [conversaId]);
          await chatbotService.registrarHistorico(conversaId, 'saida', texto, undefined, 'funcionario');
        }
      }

      if (!conv) {
        return res.status(404).json({ sucesso: false, erro: 'Conversa não encontrada.' });
      }

      // Se for conversa do site, web ou simulador, já foi gravada no histórico para o widget exibir
      const canalConv = (conv.Canal || conv.canal || 'whatsapp').toLowerCase();
      if (canalConv === 'site' || canalConv === 'web' || canalConv === 'simulador') {
        return res.json({
          sucesso: true,
          mensagem: texto,
          emAtendimentoHumano: true
        });
      }

      const destino = conv.jidOriginal || conv.JidOriginal || conv.TelefoneUsuario || conv.telefone;
      let envioOk = true;
      let erroEnvio: string | undefined;

      if (baileysWhatsAppService.estaConectado) {
        const resEnvio = await baileysWhatsAppService.enviarMensagem(destino, texto);
        envioOk = resEnvio.sucesso;
        erroEnvio = resEnvio.erro;
      } else {
        const usaMeta = config.whatsapp.provedor.toLowerCase() === 'meta';
        const service = usaMeta ? metaWhatsAppService : twilioWhatsAppService;
        const resEnvio = await service.enviarMensagem(destino, texto);
        envioOk = resEnvio.sucesso;
        erroEnvio = resEnvio.erro;
      }

      // Se o envio falhou porque não há conexão WhatsApp ativa
      if (!envioOk && !baileysWhatsAppService.estaConectado && !metaWhatsAppService.estaConfigurado && !twilioWhatsAppService.estaConfigurado) {
        erroEnvio = 'O WhatsApp não está conectado. Conecte pelo QR Code no topo do painel para enviar mensagens.';
      }

      return res.json({
        sucesso: envioOk,
        erro: erroEnvio,
        mensagem: texto,
        emAtendimentoHumano: true
      });
    } catch (err: any) {
      console.error('Erro ao responder como atendente:', err);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  }

  async encerrarConversa(req: Request, res: Response) {
    try {
      const conversaId = parseInt(String(req.params.id), 10);
      if (!isDbConnected) {
        memoryStore.encerrarConversa(conversaId);
        return res.json({ sucesso: true });
      }

      await pool.query('UPDATE "Conversas" SET "Finalizada" = true, "FluxoMensagemAtualId" = NULL WHERE "Id" = $1', [conversaId]);
      return res.json({ sucesso: true });
    } catch (err: any) {
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  }
}

export const whatsAppController = new WhatsAppController();
