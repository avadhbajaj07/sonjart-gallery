import { NextResponse } from 'next/server';
import { checkBotId } from 'botid/server';
import nodemailer from 'nodemailer';

const EMAIL_REGEX = /^[^\s@<>(),;:"[\]\\]+@[^\s@<>(),;:"[\]\\]+\.[^\s@<>(),;:"[\]\\]{2,}$/;
const URL_REGEX = /https?:\/\/[^\s]+|www\.[^\s]+/gi;
const URL_IN_IDENTITY_REGEX =
  /https?:\/\/|www\.|share\.google|\b[a-z0-9-]{2,}\.(com|net|org|ch|io|co|google|ru|xyz|info|biz|top|vip|shop|click|link|site|online)\b/i;
const SPAM_PHRASE_REGEX =
  /(>>\s*https?:\/\/|explore this reward|claim your reward|your reward|it'?s yours|backlinks?|seo services?|crypto|casino|viagra|loan offer)/i;
const SHARE_GOOGLE_REGEX = /share\.google/i;

const MIN_SUBMIT_TIME_MS = 2000;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const RATE_LIMIT_MAX_REQUESTS = 5;
const MAX_RATE_LIMIT_ENTRIES = 500;

const ipSubmissions = new Map<string, number[]>();

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripHeaderChars(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function isAllowedOrigin(req: Request): boolean {
  const secFetchSite = req.headers.get('sec-fetch-site');
  if (secFetchSite === 'cross-site') {
    return false;
  }

  const origin = req.headers.get('origin');
  if (!origin) {
    return true;
  }

  try {
    const originHost = new URL(origin).host.toLowerCase();
    const requestHost = (req.headers.get('host') || '').toLowerCase();
    const allowedHosts = new Set(['sonjart.ch', 'www.sonjart.ch']);
    if (requestHost) {
      allowedHosts.add(requestHost);
    }
    return allowedHosts.has(originHost);
  } catch {
    return false;
  }
}

function isRateLimited(req: Request): boolean {
  const forwardedFor = req.headers.get('x-forwarded-for');
  const ip = forwardedFor?.split(',')[0]?.trim() || req.headers.get('x-real-ip')?.trim();
  if (!ip) {
    return false;
  }

  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;

  if (ipSubmissions.size > MAX_RATE_LIMIT_ENTRIES) {
    for (const [key, timestamps] of ipSubmissions.entries()) {
      const recent = timestamps.filter((t) => t > windowStart);
      if (recent.length === 0) {
        ipSubmissions.delete(key);
      } else {
        ipSubmissions.set(key, recent);
      }
    }
  }

  const recent = (ipSubmissions.get(ip) || []).filter((t) => t > windowStart);
  if (recent.length >= RATE_LIMIT_MAX_REQUESTS) {
    ipSubmissions.set(ip, recent);
    return true;
  }

  recent.push(now);
  ipSubmissions.set(ip, recent);
  return false;
}

function silentSpamDrop() {
  // Return 200 OK so bots do not learn which rule caught them
  return NextResponse.json({ success: true });
}

export async function POST(req: Request) {
  try {
    if (!isAllowedOrigin(req)) {
      return NextResponse.json({ error: 'Forbidden origin.' }, { status: 403 });
    }

    // Verify request originates from a real browser session (Vercel BotID)
    const botVerification = await checkBotId();
    if (botVerification.isBot) {
      return NextResponse.json(
        { error: 'Automated submissions are not allowed.' },
        { status: 403 }
      );
    }

    if (isRateLimited(req)) {
      return NextResponse.json(
        { error: 'Too many messages sent. Please wait a few minutes and try again.' },
        { status: 429 }
      );
    }

    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
    }

    // 1. Honeypot check (real users leave this empty)
    if (typeof body.website === 'string' && body.website.trim().length > 0) {
      return silentSpamDrop();
    }

    // 2. Minimum form fill duration check (stops instant bot submissions)
    if (
      typeof body.elapsedMs !== 'number' ||
      !Number.isFinite(body.elapsedMs) ||
      body.elapsedMs < MIN_SUBMIT_TIME_MS
    ) {
      return silentSpamDrop();
    }

    const rawName = typeof body.name === 'string' ? body.name.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    const rawArtwork = typeof body.artwork === 'string' ? body.artwork.trim() : '';

    if (!rawName || !email || !message) {
      return NextResponse.json({ error: 'Name, email, and message are required.' }, { status: 400 });
    }

    if (rawName.length > 120 || email.length > 254 || message.length > 5000 || rawArtwork.length > 200) {
      return NextResponse.json({ error: 'Input exceeds allowed length.' }, { status: 400 });
    }

    if (message.length < 5) {
      return NextResponse.json({ error: 'Please enter a slightly longer message.' }, { status: 400 });
    }

    if (!EMAIL_REGEX.test(email)) {
      return NextResponse.json({ error: 'Please enter a valid email address.' }, { status: 400 });
    }

    const name = stripHeaderChars(rawName);
    const artwork = stripHeaderChars(rawArtwork);

    // 3. Block URLs/domains in name or artwork fields (blocks link-in-name spam)
    if (URL_IN_IDENTITY_REGEX.test(name) || (artwork && URL_IN_IDENTITY_REGEX.test(artwork))) {
      return silentSpamDrop();
    }

    // 4. Filter obvious link-spam / phishing lures in message body
    if (SHARE_GOOGLE_REGEX.test(message)) {
      return silentSpamDrop();
    }

    const urlMatches = message.match(URL_REGEX) || [];
    if (urlMatches.length >= 3) {
      return silentSpamDrop();
    }
    if (urlMatches.length >= 1 && SPAM_PHRASE_REGEX.test(message)) {
      return silentSpamDrop();
    }

    // Escape all user-provided strings before inserting into HTML emails
    const escapedName = escapeHtml(name);
    const escapedEmail = escapeHtml(email);
    const escapedMessage = escapeHtml(message);
    const escapedArtwork = artwork ? escapeHtml(artwork) : '';

    // Configure the Hostinger SMTP transporter safely using environment variables
    const transporter = nodemailer.createTransport({
      host: 'smtp.hostinger.com',
      port: 465,
      secure: true, // SSL
      auth: {
        user: process.env.SMTP_EMAIL || '',
        pass: process.env.SMTP_PASSWORD || '',
      },
    });

    const destinationEmail = process.env.RECEIVER_EMAIL || process.env.SMTP_EMAIL || '';

    // Email Subject based on whether it's an artwork inquiry or a general contact form
    const subject = artwork
      ? `Artwork Inquiry: ${artwork} - from ${name}`
      : `New Website Message from ${name}`;

    // Email body content
    const htmlContent = `
      <h3>New Message from sonjART Website</h3>
      <p><strong>Name:</strong> ${escapedName}</p>
      <p><strong>Email:</strong> ${escapedEmail}</p>
      ${escapedArtwork ? `<p><strong>Inquiring About:</strong> ${escapedArtwork}</p>` : ''}
      <br />
      <p><strong>Message:</strong></p>
      <p style="white-space: pre-wrap;">${escapedMessage}</p>
    `;

    // Send the email to the destination (client's Gmail)
    const info = await transporter.sendMail({
      from: `"sonjART Website" <${process.env.SMTP_EMAIL}>`, // Sender address must match the authenticated user
      to: destinationEmail, // The client's Gmail address where they want to receive emails
      replyTo: email,       // Allows clicking 'Reply' to reply directly to the customer
      subject: subject,
      html: htmlContent,
    });

    // Only send the auto-reply if the message contains no links (prevents auto-reply spam relay abuse)
    if (urlMatches.length === 0) {
      const customerSubject = artwork
        ? 'Thank you for your artwork inquiry — sonjART'
        : 'Thank you for your message — sonjART';

      const customerHtmlContent = `
        <div style="font-family: 'Helvetica Neue', Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 40px 20px; color: #333333; background-color: #ffffff; line-height: 1.6;">
          
          <!-- Header / Logo Area -->
          <div style="text-align: center; border-bottom: 1px solid #eeeeee; padding-bottom: 30px; margin-bottom: 30px;">
            <h1 style="font-weight: 300; letter-spacing: 0.2em; font-size: 24px; color: #000000; margin: 0;">sonjART</h1>
            <p style="font-size: 12px; letter-spacing: 0.1em; color: #888888; text-transform: uppercase; margin-top: 10px;">Original artworks by international artists, spanning styles from realism to expressionism.</p>
          </div>

          <!-- Main Content -->
          <p style="font-size: 16px;">Dear ${escapedName},</p>
          
          <p style="font-size: 16px;">
            ${escapedArtwork
              ? `Thank you so much for your interest in acquiring <strong>${escapedArtwork}</strong>. We have successfully received your inquiry.`
              : `Thank you for reaching out to us. We have successfully received your message.`}
          </p>

          <p style="font-size: 16px;">
            Our curation team will review your message and get back to you shortly with more details and next steps. We deeply appreciate your interest in our artists' collection.
          </p>

          <p style="font-size: 16px; margin-top: 40px; margin-bottom: 60px;">
            Warm regards,<br />
            <strong>Sonja Schlagel &amp; The sonjART Team</strong>
          </p>

          <div style="border-top: 1px solid #eeeeee; padding-top: 30px; text-align: center; font-size: 12px; color: #888888;">
            <p style="margin: 0;"><strong>sonjART Galerie</strong><br />Zürich, Switzerland</p>
            <p style="margin-top: 10px;">
              <a href="https://sonjart.ch" style="color: #888888; text-decoration: none;">www.sonjart.ch</a> | 
              <a href="mailto:info@sonjart.ch" style="color: #888888; text-decoration: none;">info@sonjart.ch</a>
            </p>
          </div>
        </div>
      `;

      await transporter.sendMail({
        from: `"sonjART Gallery" <${process.env.SMTP_EMAIL}>`,
        to: email,
        subject: customerSubject,
        html: customerHtmlContent,
      });
    }

    return NextResponse.json({ success: true, messageId: info.messageId });
  } catch (error) {
    console.error('Failed to send email:', error);
    return NextResponse.json({ error: 'Failed to send the message. Please try again later.' }, { status: 500 });
  }
}
