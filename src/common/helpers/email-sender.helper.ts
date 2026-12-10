import * as nodemailer from 'nodemailer';
import { MAIL_PASS, MAIL_USER } from '@config';
import axios from 'axios';

export async function sendMailHelper(to: string, subject: string, text: string, html?: string, qrBuffer?: Buffer) {
  const transporter = nodemailer.createTransport({
    host: process.env.MAIL_HOST || 'mail.hosting.reg.ru',
    port: 465,
    secure: true,
    auth: {
      user: MAIL_USER,
      pass: MAIL_PASS,
    },
    tls: { rejectUnauthorized: true },
  });

  const mailOptions: any = {
    from: `"Jetsim" <${MAIL_USER}>`,
    to,
    subject,
    text,
    html,
  };

  if (qrBuffer) {
    mailOptions.attachments = [
      {
        filename: 'qrcode.png',
        content: qrBuffer,
        cid: 'qrimage', // HTML ichida ishlatadigan ID
      },
    ];
  }

  const info = await transporter.sendMail(mailOptions);

  console.log('✅ Mail sent:', info.messageId);
  return info;
}

export function newOrderMessage(
  customerName: string,
  orderId: number,
  fasturl: string,
  tariffName: string,
  dataMb: number,
  minutes: number,
  sms: number,
  pin1: string,
  pin2: string,
  puk1: string,
  puk2: string,
) {
  return `
  <!doctype html>
  <html>
    <body style="font-family:Arial,Helvetica,sans-serif;line-height:1.6;color:#333;margin:0;padding:0;background:#f5f7fb">
      <div style="max-width:650px;margin:40px auto;background:#fff;padding:30px;border-radius:16px;box-shadow:0 4px 12px rgba(0,0,0,0.08)">

        <!-- Header -->
        <div style="text-align:center;border-bottom:2px solid #f0f0f0;padding-bottom:20px;margin-bottom:20px">
          <h2 style="margin:0;color:#222">Здравствуйте, ${customerName} 👋</h2>
          <p style="margin:8px 0 0;font-size:15px;color:#666">
            Ваш заказ <b>№${orderId}</b> готов
          </p>
        </div>

        <!-- Tariff details -->
        <h3 style="margin:0 0 16px;color:#444;font-size:18px">📦 Детали тарифа</h3>
        <table style="width:100%;border-collapse:collapse;font-size:15px;margin-bottom:28px">
          <tr style="background:#f9fafc">
            <td style="padding:10px 12px;border:1px solid #eee">Тариф</td>
            <td style="padding:10px 12px;border:1px solid #eee"><b>${tariffName}</b></td>
          </tr>
          <tr>
            <td style="padding:10px 12px;border:1px solid #eee">Интернет</td>
            <td style="padding:10px 12px;border:1px solid #eee"><b>${dataMb} MB</b></td>
          </tr>
          <tr style="background:#f9fafc">
            <td style="padding:10px 12px;border:1px solid #eee">Минуты</td>
            <td style="padding:10px 12px;border:1px solid #eee"><b>${minutes}</b></td>
          </tr>
          <tr>
            <td style="padding:10px 12px;border:1px solid #eee">SMS</td>
            <td style="padding:10px 12px;border:1px solid #eee"><b>${sms}</b></td>
          </tr>
          <tr style="background:#f9fafc">
            <td style="padding:10px 12px;border:1px solid #eee">PIN1</td>
            <td style="padding:10px 12px;border:1px solid #eee"><b>${pin1}</b></td>
          </tr>
          <tr>
            <td style="padding:10px 12px;border:1px solid #eee">PIN2</td>
            <td style="padding:10px 12px;border:1px solid #eee"><b>${pin2}</b></td>
          </tr>
          <tr style="background:#f9fafc">
            <td style="padding:10px 12px;border:1px solid #eee">PUK1</td>
            <td style="padding:10px 12px;border:1px solid #eee"><b>${puk1}</b></td>
          </tr>
          <tr>
            <td style="padding:10px 12px;border:1px solid #eee">PUK2</td>
            <td style="padding:10px 12px;border:1px solid #eee"><b>${puk2}</b></td>
          </tr>
        </table>

        <!-- Fast URL -->
        <div style="margin-top:28px;text-align:center">
          <p style="margin-bottom:12px;font-size:15px;color:#444; text-align:center;">
            <a href="${fasturl}" style="color:#1a73e8; text-decoration:none;" target="_blank">
              Быстрая установка eSIM для Apple
            </a>
          </p>
        </div>
      </div>
    </body>
  </html>
  `;
}

export function otpEmailTemplate(userEmail: string, otp: string, ttlMinutes: number): string {
  return `
  <!doctype html>
  <html>
    <body style="font-family:Arial,Helvetica,sans-serif;line-height:1.6;color:#333;margin:0;padding:0;background:#f5f7fb">
      <div style="max-width:650px;margin:40px auto;background:#fff;padding:30px;border-radius:16px;box-shadow:0 4px 12px rgba(0,0,0,0.08)">

        <!-- Header -->
        <div style="text-align:center;border-bottom:2px solid #f0f0f0;padding-bottom:20px;margin-bottom:20px">
          <h2 style="margin:0;color:#222">Здравствуйте, ${userEmail} 👋</h2>
          <p style="margin:8px 0 0;font-size:15px;color:#666">
            Ваш одноразовый пароль (OTP) готов!
          </p>
        </div>

        <!-- OTP Details -->
        <h3 style="margin:0 0 16px;color:#444;font-size:18px">🔑 Ваш OTP код</h3>
        <div style="text-align:center;margin:24px 0">
          <p style="font-size:24px;font-weight:bold;color:#222;letter-spacing:2px;padding:12px;background:#f9fafc;border-radius:8px">
            ${otp}
          </p>
          <p style="font-size:15px;color:#666;margin-top:12px">
            Этот код действителен в течение <b>${ttlMinutes} минут</b>.
          </p>
        </div>

        <!-- Instructions -->
        <div style="margin-top:28px;">
          <p style="font-size:15px;color:#444;margin-bottom:12px">
            Пожалуйста, не делитесь этим OTP кодом ни с кем. Используйте его только для подтверждения.
          </p>
        </div>

        <!-- Footer -->
        <div style="text-align:center;margin-top:28px;padding-top:20px;border-top:2px solid #f0f0f0">
          <p style="font-size:14px;color:#666;margin:0">
            &copy; ${new Date().getFullYear()} Jetsim. Все права защищены.
          </p>
        </div>

      </div>
    </body>
  </html>
  `;
}

export function sendOtpFromAnotherService(userEmail: string, otpCode: string, ttlMinutes: number) {
  const base = new URL(process.env.OTP_SENDER_URL || 'http://127.0.0.1:4000');
  if (base.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) throw new Error('OTP sender requires HTTPS');
  if (!process.env.MAIL_SERVICE_KEY) throw new Error('Mail service authentication not configured');

  return axios.post(`${process.env.OTP_SENDER_URL || 'http://127.0.0.1:4000'}/mail/send-otp`, {
    userEmail,
    otpCode,
    ttlMinutes,
  }, { headers: { 'X-Service-Key': process.env.MAIL_SERVICE_KEY }, timeout: 15000 });
}

export interface EsimReadyInfo {
  tariffName?: string | null;
  /** Объём в ГБ */
  dataGb?: number | null;
}

const escapeHtml = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

const siteUrl = () => (process.env.SITE_URL || 'https://jetsim.ru').replace(/\/+$/, '');

/**
 * Письмо «eSIM готова»: QR во вложении, инструкция по установке, как войти в личный кабинет и ссылка на «Мои eSIM».
 * Код активации и ссылки на загруженные файлы в тело письма не кладём: установка — по QR из вложения или из личного кабинета.
 */
export function esimReadyEmail(info: EsimReadyInfo = {}) {
  const base = siteUrl();
  const myEsim = `${base}/myesim`;
  const login = `${base}/login`;
  const support = { telegram: '@jetsim_support_bot', telegramUrl: 'https://t.me/jetsim_support_bot', phone: '+7 933 900-00-03' };
  const tariff = info.tariffName ? escapeHtml(info.tariffName) : '';
  const data = info.dataGb ? ` · ${escapeHtml(info.dataGb)} ГБ` : '';

  const steps = (items: string[]) =>
    items.map((t, i) => `<tr><td style="vertical-align:top;padding:6px 12px 6px 0;font-weight:bold;color:#1978e5">${i + 1}.</td><td style="padding:6px 0">${t}</td></tr>`).join('');
  const btn = (href: string, label: string) =>
    `<a href="${href}" style="display:inline-block;background:#1978e5;color:#fff;text-decoration:none;font-weight:bold;padding:14px 28px;border-radius:10px">${label}</a>`;

  const html = `<!doctype html>
<html><body style="margin:0;padding:0;background:#f5f7fb;font-family:Arial,Helvetica,sans-serif;color:#333;line-height:1.55">
<div style="max-width:620px;margin:32px auto;background:#fff;border-radius:16px;padding:32px">
  <h1 style="margin:0 0 8px;font-size:22px;color:#112d6c">Ваша eSIM готова ✈️</h1>
  ${tariff ? `<p style="margin:0 0 20px;color:#667085">Тариф: <b>${tariff}</b>${data}</p>` : '<p style="margin:0 0 20px"></p>'}
  <p style="margin:0 0 12px">QR-код для установки — во вложении к этому письму (и он всегда доступен в личном кабинете).</p>
  <div style="text-align:center;margin:20px 0"><img src="cid:qrimage" alt="QR-код eSIM" width="220" height="220" style="border:1px solid #e5e7eb;border-radius:12px"></div>

  <h2 style="font-size:17px;color:#112d6c;margin:28px 0 8px">Как установить eSIM</h2>
  <table style="border-collapse:collapse;font-size:15px">${steps([
    'Подключитесь к Wi-Fi или мобильному интернету: для установки нужен интернет.',
    'Откройте на телефоне <b>Настройки → Сотовая связь / Мобильная сеть → Добавить eSIM</b> и отсканируйте QR-код (с другого экрана или распечатки).',
    'Дождитесь завершения установки и назовите линию, например «JetSim».',
    'В день поездки на месте включите линию JetSim и <b>«Передачу данных в роуминге»</b>, а основную линию оставьте для звонков.',
  ])}</table>

  <h2 style="font-size:17px;color:#112d6c;margin:28px 0 8px">Личный кабинет: все ваши eSIM в одном месте</h2>
  <p style="margin:0 0 8px">В кабинете видны QR-код, остаток трафика и срок действия, а также можно докупить новую eSIM.</p>
  <table style="border-collapse:collapse;font-size:15px">${steps([
    `Откройте <a href="${login}" style="color:#1978e5">${base.replace(/^https?:\/\//, '')}</a> и нажмите «Войти».`,
    'Введите e-mail, на который пришло это письмо.',
    'Введите код из письма — пароль не нужен.',
    'Откройте раздел «Мои eSIM».',
  ])}</table>
  <p style="text-align:center;margin:24px 0">${btn(myEsim, 'Открыть «Мои eSIM»')}</p>

  <p style="margin:24px 0 4px;font-size:14px;color:#667085">Что-то не получилось? Мы на связи 24/7: Telegram <a href="${support.telegramUrl}" style="color:#1978e5">${support.telegram}</a>, телефон ${support.phone}.</p>
  <hr style="border:none;border-top:1px solid #eee;margin:24px 0">

  <h2 style="font-size:16px;color:#112d6c;margin:0 0 8px">Your eSIM is ready</h2>
  <p style="margin:0 0 8px;font-size:14px">The QR code is attached to this email. Open <b>Settings → Cellular / Mobile network → Add eSIM</b>, scan it, and turn on data roaming for the JetSim line when you arrive.</p>
  <p style="margin:0;font-size:14px">Manage all your eSIMs (QR code, data left, validity): sign in at <a href="${login}" style="color:#1978e5">${base.replace(/^https?:\/\//, '')}</a> with this email and the one-time code, then open <a href="${myEsim}" style="color:#1978e5">My eSIMs</a>.</p>
</div></body></html>`;

  const text = [
    'Ваша eSIM готова.',
    info.tariffName ? `Тариф: ${info.tariffName}${info.dataGb ? `, ${info.dataGb} ГБ` : ''}` : '',
    '',
    'QR-код для установки — во вложении к письму.',
    'Установка: Настройки → Сотовая связь / Мобильная сеть → Добавить eSIM → отсканируйте QR-код.',
    '',
    `Личный кабинет: откройте ${login}, нажмите «Войти», введите e-mail из этого письма и код из письма (пароль не нужен), затем откройте «Мои eSIM».`,
    `Мои eSIM: ${myEsim}`,
    '',
    `Поддержка 24/7: Telegram ${support.telegram}, телефон ${support.phone}`,
    '',
    `Your eSIM is ready. The QR code is attached. Manage your eSIMs: ${myEsim}`,
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');

  return { subject: 'Ваша eSIM JetSim готова / Your JetSim eSIM is ready', text, html };
}

export function sendEsimReadyMail(to: string, simId: number, qrBuffer: Buffer, info?: EsimReadyInfo) {
  const mail = esimReadyEmail(info);
  return sendMailHelper(to, mail.subject, mail.text, mail.html, qrBuffer);
}
