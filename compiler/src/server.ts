import Fastify from 'fastify';
import cors from '@fastify/cors';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import client, { Counter, Histogram, Gauge } from '@prometheus-io/client';

// Habilita métricas de sistema do Node.js
client.collectDefaultMetrics({ prefix: 'scia_compiler_' });

const compilerJobsTotal = new Counter({
  name: 'scia_compiler_jobs_total',
  help: 'Total de compilações LaTeX executadas pelo worker',
  labelNames: ['status'],
});

const compilerDurationSeconds = new Histogram({
  name: 'scia_compiler_duration_seconds',
  help: 'Duração da compilação LaTeX em segundos',
  buckets: [0.5, 1, 2, 3, 5, 10, 15, 25, 30],
});

const compilerActiveJobs = new Gauge({
  name: 'scia_compiler_active_jobs',
  help: 'Número de compilações LaTeX sendo processadas concorrentemente',
});

const fastify = Fastify({
  logger: {
    level: 'info',
  },
});

await fastify.register(cors, {
  origin: true,
  methods: ['GET', 'POST'],
});

fastify.get('/health', async () => {
  return {
    status: 'healthy',
    service: 'latex-compiler-worker',
    timestamp: new Date().toISOString(),
  };
});

fastify.get('/metrics', async (request, reply) => {
  reply.header('Content-Type', client.register.contentType);
  return client.register.metrics();
});

interface CompileFileItem {
  path: string;
  type?: 'text' | 'binary_base64' | 'binary_url';
  content?: string;
  url?: string;
}

type TexEngine = 'pdflatex' | 'xelatex' | 'lualatex';
const ALLOWED_ENGINES = new Set<TexEngine>(['pdflatex', 'xelatex', 'lualatex']);

interface CompileRequestBody {
  documentId?: string;
  mainEntry?: string; // padrão: 'main.tex'
  content?: string; // retrocompatibilidade para chamada simples com 1 arquivo
  files?: CompileFileItem[];
  engine?: TexEngine;
  draftMode?: boolean;
  stopOnError?: boolean;
}

fastify.post<{ Body: CompileRequestBody }>('/compile', async (request, reply) => {
  const {
    content,
    files,
    mainEntry,
    documentId = 'doc',
    engine = 'pdflatex',
    draftMode = false,
    stopOnError = false,
  } = request.body || {};

  if (!ALLOWED_ENGINES.has(engine)) {
    return reply.status(400).send({
      success: false,
      error: `Engine LaTeX inválida: "${String(engine)}". Permitidas: pdflatex, xelatex, lualatex.`,
    });
  }

  if (!content && (!files || files.length === 0)) {
    return reply.status(400).send({
      success: false,
      error: 'O corpo da requisição deve conter "content" ou a lista "files" com os arquivos do projeto LaTeX.',
    });
  }

  if (files && files.length > 0) {
    if (!mainEntry) {
      return reply.status(400).send({
        success: false,
        error: 'O parâmetro "mainEntry" é obrigatório e estrito quando "files" é fornecido (sem fallback).',
      });
    }
    const normalizedTarget = path.normalize(mainEntry).replace(/^(\.\.[\/\\])+/, '');
    const foundEntry = files.some(
      (f) => path.normalize(f.path).replace(/^(\.\.[\/\\])+/, '') === normalizedTarget
    );
    if (!foundEntry) {
      return reply.status(400).send({
        success: false,
        error: `O arquivo principal de compilação "${mainEntry}" não foi localizado na lista "files" do projeto.`,
      });
    }
  }

  const safeMainEntry = mainEntry
    ? path.normalize(mainEntry).replace(/^(\.\.[\/\\])+/, '')
    : 'main.tex'; // Válido apenas quando chamado com string simples "content"


  const jobId = crypto.randomUUID();
  const sandboxDir = path.join(os.tmpdir(), `tex-sandbox-${jobId}`);
  const startTime = process.hrtime();
  compilerActiveJobs.inc();

  try {
    // 1. Cria diretório efêmero isolado para esta compilação
    await fs.mkdir(sandboxDir, { recursive: true });

    // 2. Prepara os arquivos no sandbox
    if (files && files.length > 0) {
      for (const file of files) {
        // Prevenção de Path Traversal
        const safeRelativePath = path.normalize(file.path).replace(/^(\.\.[\/\\])+/, '');
        const targetPath = path.join(sandboxDir, safeRelativePath);
        await fs.mkdir(path.dirname(targetPath), { recursive: true });

        if (file.type === 'binary_url' && file.url) {
          if (draftMode) {
            continue;
          }
          try {
            const res = await fetch(file.url);
            if (!res.ok) {
              request.log.warn({ url: file.url, status: res.status }, 'Falha ao baixar asset do MinIO');
              continue;
            }
            const arrayBuffer = await res.arrayBuffer();
            await fs.writeFile(targetPath, Buffer.from(arrayBuffer));
          } catch (downloadErr) {
            request.log.error({ err: downloadErr, file: file.path }, 'Erro ao baixar asset remoto');
          }
        } else if (file.type === 'binary_base64' && file.content) {
          await fs.writeFile(targetPath, Buffer.from(file.content, 'base64'));
        } else {
          await fs.writeFile(targetPath, file.content || '', 'utf-8');
        }
      }
    } else if (content) {
      const texPath = path.join(sandboxDir, 'main.tex');
      await fs.writeFile(texPath, content, 'utf-8');
    }

    const entryFullPath = path.join(sandboxDir, safeMainEntry);
    const entryBaseName = path.parse(safeMainEntry).name;

    request.log.info({ jobId, documentId, mainEntry: safeMainEntry, filesCount: files?.length || 1 }, 'Iniciando compilação LaTeX em sandbox');

    // Helper para execução segura de processos no sandbox
    const runProcess = (
      cmd: string,
      args: string[],
      timeoutMs = 25000
    ): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
      return new Promise((resolve) => {
        let stdout = '';
        let stderr = '';

        const child = spawn(cmd, args, {
          timeout: timeoutMs,
          cwd: sandboxDir,
        });

        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString();
        });

        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString();
        });

        child.on('close', (code) => {
          resolve({ exitCode: code ?? 1, stdout, stderr });
        });

        child.on('error', (err) => {
          stderr += `\nErro ao disparar processo ${cmd}: ${err.message}`;
          resolve({ exitCode: 1, stdout, stderr });
        });
      });
    };

    // 3. Executa o motor TeX selecionado com proteções de segurança (-no-shell-escape)
    const texArgs = [
      '-interaction=nonstopmode',
      ...(stopOnError ? ['-halt-on-error'] : []),
      '-no-shell-escape',
      `-output-directory=${sandboxDir}`,
      ...(draftMode ? [`\\PassOptionsToPackage{draft}{graphicx}\\input{${entryFullPath}}`] : [entryFullPath]),
    ];

    let compileResult = await runProcess(engine, texArgs);

    // Se gerou .aux, verifica se há citações bibliográficas que requerem bibtex
    const auxPath = path.join(sandboxDir, `${entryBaseName}.aux`);
    let requiresBibtex = false;
    try {
      const auxContent = await fs.readFile(auxPath, 'utf-8');
      if (auxContent.includes('\\bibdata') || auxContent.includes('\\citation')) {
        requiresBibtex = true;
      }
    } catch {
      // Ignora erro ao ler .aux
    }

    const bcfPath = path.join(sandboxDir, `${entryBaseName}.bcf`);
    let requiresBiber = false;
    try {
      await fs.access(bcfPath);
      requiresBiber = true;
    } catch {
      // Ignora erro se .bcf não existir
    }

    if (requiresBiber) {
      request.log.info({ jobId, entryBaseName }, 'Executando biber para resolver citações com biblatex');
      await runProcess('biber', [entryBaseName], 20000);
      await runProcess(engine, texArgs);
    } else if (requiresBibtex) {
      request.log.info({ jobId, entryBaseName }, 'Executando bibtex para resolver citações bibliográficas');
      await runProcess('bibtex', [entryBaseName], 15000);
      // Passe 2 pós-bibtex para incorporar as referências
      await runProcess(engine, texArgs);
    }

    // Passe final de consolidação de referências cruzadas (\ref, \label, sumário)
    compileResult = await runProcess(engine, texArgs);

    const pdfPath = path.join(sandboxDir, `${entryBaseName}.pdf`);
    const logPath = path.join(sandboxDir, `${entryBaseName}.log`);

    let pdfExists = false;
    try {
      await fs.access(pdfPath);
      pdfExists = true;
    } catch {
      pdfExists = false;
    }

    if (pdfExists) {
      const pdfBuffer = await fs.readFile(pdfPath);
      request.log.info({ jobId, size: pdfBuffer.length }, 'Compilação concluída com sucesso');
      compilerJobsTotal.inc({ status: 'success' });

      return reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `inline; filename="${documentId}.pdf"`)
        .header('Content-Length', pdfBuffer.length)
        .send(pdfBuffer);
    } else {
      compilerJobsTotal.inc({ status: 'compilation_error' });
      // Se não gerou PDF, extrai trecho do log de erro do LaTeX
      let logContent = compileResult.stdout;
      try {
        logContent = await fs.readFile(logPath, 'utf-8');
      } catch {
        // Usa stdout se log não estiver disponível
      }

      // Filtra linhas de erro iniciadas com "!"
      const errorLines = logContent
        .split('\n')
        .filter((line) => line.startsWith('!') || line.includes('Error:') || line.includes('Fatal error'))
        .slice(0, 10);

      request.log.warn({ jobId, errorLines }, 'Falha na compilação do LaTeX');

      return reply.status(422).send({
        success: false,
        error: 'Erro de compilação do documento LaTeX',
        details: errorLines.length > 0 ? errorLines.join('\n') : logContent.slice(-1500),
      });
    }
  } catch (err: unknown) {
    compilerJobsTotal.inc({ status: 'internal_error' });
    const message = err instanceof Error ? err.message : 'Erro interno no compilador';
    request.log.error({ jobId, err }, 'Erro inesperado no worker de compilação');
    return reply.status(500).send({
      success: false,
      error: message,
    });
  } finally {
    compilerActiveJobs.dec();
    const diff = process.hrtime(startTime);
    compilerDurationSeconds.observe(diff[0] + diff[1] / 1e9);

    // 3. Limpeza obrigatória do diretório efêmero no disco
    try {
      await fs.rm(sandboxDir, { recursive: true, force: true });
    } catch {
      // Ignora falhas na limpeza temporária
    }
  }
});

const PORT = Number(process.env.PORT) || 4000;
const HOST = process.env.HOST || '0.0.0.0';

try {
  await fastify.listen({ port: PORT, host: HOST });
  console.log(`[Compiler Service] Microserviço TeX Live rodando na porta ${PORT}`);
} catch (err) {
  fastify.log.error(err);
  process.exit(1);
}
