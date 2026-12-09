import ExcelJS from "exceljs";
import nodemailer from "nodemailer";

import { env } from "../../config/env.js";
import { HttpError } from "../../middlewares/http-error.js";
import type { ResponsesRepository } from "../responses/responses.repository.js";
import type { SurveysService } from "../surveys/surveys.service.js";
import type { ExportDateQuery } from "./exports.validation.js";

export class ExportsService {
  constructor(
    private readonly responsesRepository: ResponsesRepository,
    private readonly surveysService: SurveysService,
  ) {}

  async exportSurveyResponses(surveyId: string, filters: ExportDateQuery) {
    const survey = await this.surveysService.getDefinitions(surveyId);
    const responses = await this.responsesRepository.findForExport(surveyId, {
      from: filters.from ? new Date(`${filters.from}T00:00:00.000Z`) : undefined,
      toExclusive: filters.to
        ? new Date(new Date(`${filters.to}T00:00:00.000Z`).getTime() + 24 * 60 * 60 * 1000)
        : undefined,
    });

    const responseCountByVersion = new Map<number, number>();
    const selectionCountByOption = new Map<string, number>();
    const textCountByAnswer = new Map<string, number>();
    for (const response of responses) {
      responseCountByVersion.set(
        response.surveyVersion,
        (responseCountByVersion.get(response.surveyVersion) ?? 0) + 1,
      );
      for (const answer of response.answers) {
        if (answer.text) {
          const key = JSON.stringify([response.surveyVersion, answer.questionId, answer.text]);
          textCountByAnswer.set(key, (textCountByAnswer.get(key) ?? 0) + 1);
        }
        for (const optionId of answer.optionIds) {
          const key = JSON.stringify([response.surveyVersion, answer.questionId, optionId]);
          selectionCountByOption.set(key, (selectionCountByOption.get(key) ?? 0) + 1);
        }
      }
    }

    const header = [
      "surveyVersion",
      "question",
      "answer",
      "selectionCount",
      "responseCount",
      "percentageOfResponses",
    ];
    const rows = survey.versions.flatMap((version) =>
      version.questions.flatMap((question) =>
        question.type === "open"
          ? [...textCountByAnswer.entries()].flatMap(([key, selectionCount]) => {
              const [answerVersion, questionId, text] = JSON.parse(key) as [number, string, string];
              if (answerVersion !== version.version || questionId !== question.id) return [];
              const responseCount = responseCountByVersion.get(version.version) ?? 0;
              const percentage = responseCount === 0 ? 0 : Number(((selectionCount / responseCount) * 100).toFixed(1));
              return [[version.version, question.prompt, text, selectionCount, responseCount, percentage]];
            })
          : question.options.map((option) => {
          const responseCount = responseCountByVersion.get(version.version) ?? 0;
          const selectionCount =
            selectionCountByOption.get(JSON.stringify([version.version, question.id, option.id])) ?? 0;
          const percentage =
            responseCount === 0 ? 0 : Number(((selectionCount / responseCount) * 100).toFixed(1));
          return [version.version, question.prompt, option.label, selectionCount, responseCount, percentage];
        }),
      ),
    );

    const csv = `\uFEFF${[header, ...rows].map((row) => row.map(escapeCsvCell).join(",")).join("\r\n")}`;
    const from = filters.from ?? "start";
    const to = filters.to ?? "end";

    return {
      csv,
      fileName: `survey-${surveyId}-${from}-to-${to}.csv`,
    };
  }

  async emailSurveyResponses(surveyId: string, user: { id: string; email: string }) {
    const recipient = env.SURVEY_REPORT_RECIPIENT_EMAIL;
    const from = env.GMAIL_USER;
    console.log(recipient, from, env.GOOGLE_OAUTH_CLIENT_ID, env.GOOGLE_OAUTH_CLIENT_SECRET, env.GOOGLE_OAUTH_REFRESH_TOKEN);
    if (
      !recipient ||
      !from ||
      !env.GOOGLE_OAUTH_CLIENT_ID ||
      !env.GOOGLE_OAUTH_CLIENT_SECRET ||
      !env.GOOGLE_OAUTH_REFRESH_TOKEN
    ) {
      throw new HttpError(503, "Survey report email is not configured");
    }

    const survey = await this.surveysService.getDefinitions(surveyId);
    const responses = await this.responsesRepository.findForExport(surveyId, { userId: user.id });
    const workbook = new ExcelJS.Workbook();
    workbook.creator = "Transportes Cuestionario";
    workbook.created = new Date();

    const statistics = workbook.addWorksheet("Estadísticas");
    statistics.columns = [
      { header: "Fecha", key: "date", width: 18 },
      { header: "Encuestas completadas", key: "count", width: 25 },
      { header: "Email del encuestador", key: "email", width: 34 },
    ];
    styleHeader(statistics.getRow(1));

    const countsByDate = new Map<string, number>();
    for (const response of responses) {
      const date = formatDate(response.submittedAt, env.REPORT_TIME_ZONE);
      countsByDate.set(date, (countsByDate.get(date) ?? 0) + 1);
    }
    for (const [date, count] of [...countsByDate].sort(([left], [right]) => left.localeCompare(right))) {
      statistics.addRow({ date, count, email: user.email });
    }
    if (!countsByDate.size) {
      statistics.addRow({ date: formatDate(new Date(), env.REPORT_TIME_ZONE), count: 0, email: user.email });
    }
    statistics.views = [{ state: "frozen", ySplit: 1 }];

    const usedSheetNames = new Set(["Estadísticas"]);
    for (const response of responses) {
      const version = survey.versions.find((item) => item.version === response.surveyVersion);
      const worksheet = workbook.addWorksheet(
        uniqueSheetName(formatDateTime(response.submittedAt, env.REPORT_TIME_ZONE), usedSheetNames),
      );
      worksheet.columns = [
        { header: "Pregunta", key: "question", width: 55 },
        { header: "Respuesta", key: "answer", width: 60 },
      ];
      worksheet.addRow({ question: "Email del encuestador", answer: user.email });
      worksheet.addRow({ question: "Fecha y hora de envío", answer: formatDateTime(response.submittedAt, env.REPORT_TIME_ZONE) });
      worksheet.addRow({});
      const headerRow = worksheet.addRow({ question: "Pregunta", answer: "Respuesta" });
      styleHeader(headerRow);
      for (const answer of response.answers) {
        const question = version?.questions.find((item) => item.id === answer.questionId);
        if (!question) continue;
        const selectedLabels = question.options
          .filter((option) => answer.optionIds.includes(option.id))
          .map((option) => option.label);
        worksheet.addRow({
          question: question.prompt,
          answer: answer.text ?? selectedLabels.join("; "),
        });
      }
      worksheet.views = [{ state: "frozen", ySplit: 4 }];
    }

    const transport = nodemailer.createTransport({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      auth: {
        type: "OAuth2",
        user: from,
        clientId: env.GOOGLE_OAUTH_CLIENT_ID,
        clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET,
        refreshToken: env.GOOGLE_OAUTH_REFRESH_TOKEN,
      },
    });
    const attachment = Buffer.from(await workbook.xlsx.writeBuffer());
    const fileName = `respuestas-${safeFileName(survey.versions.at(-1)?.title ?? surveyId)}.xlsx`;
    await transport.sendMail({
      from,
      to: recipient,
      subject: `Respuestas: ${survey.versions.at(-1)?.title ?? "Encuesta"}`,
      text: `Adjuntamos el historial de ${responses.length} encuesta(s) completada(s) por ${user.email}. El archivo incluye el historial completo disponible al momento del envío.`,
      attachments: [{ filename: fileName, content: attachment, contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }],
    });

    return { responseCount: responses.length, recipient };
  }
}

function formatDate(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function formatDateTime(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day} ${values.hour}-${values.minute}-${values.second}`;
}

function uniqueSheetName(baseName: string, usedNames: Set<string>) {
  let candidate = baseName.slice(0, 31);
  let suffix = 2;
  while (usedNames.has(candidate)) {
    const ending = ` (${suffix})`;
    candidate = `${baseName.slice(0, 31 - ending.length)}${ending}`;
    suffix += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

function styleHeader(row: ExcelJS.Row) {
  row.font = { bold: true };
}

function safeFileName(value: string) {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9-_]+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "encuesta";
}

function escapeCsvCell(value: string | number) {
  let cell = String(value);
  if (/^\s*[=+\-@]/.test(cell)) cell = `'${cell}`;
  return `"${cell.replaceAll('"', '""')}"`;
}
