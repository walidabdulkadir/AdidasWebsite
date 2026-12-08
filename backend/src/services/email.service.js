function escapeHTML(value = "") {
  return String(value).replace(/[&<>"']/g, (character) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };

    return entities[character];
  });
}

export async function sendOTPEmail(email, firstName, otp) {
  // Validate required environment variables.
  const requiredVariables = [
    "BREVO_API_KEY",
    "BREVO_SENDER_NAME",
    "BREVO_SENDER_EMAIL",
  ];

  for (const variable of requiredVariables) {
    if (!process.env[variable]) {
      throw new Error(`${variable} is missing from .env`);
    }
  }

  // Validate recipient.
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("Invalid recipient email address");
  }

  // Escape user-provided content before inserting into HTML.
  const safeName = escapeHTML(firstName || "Customer");
  const safeOTP = escapeHTML(otp);

  // Send email through Brevo.
  const controller = new AbortController();

  const timeout = setTimeout(() => {
    controller.abort();
  }, 15000);

  try {
    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",

      headers: {
        "api-key": process.env.BREVO_API_KEY,
        "Content-Type": "application/json",
        accept: "application/json",
      },

      signal: controller.signal,

      body: JSON.stringify({
        sender: {
          name: process.env.BREVO_SENDER_NAME,
          email: process.env.BREVO_SENDER_EMAIL,
        },

        to: [
          {
            email,
            name: firstName || "Customer",
          },
        ],

        subject: "Verify your Adidas Store account",

        htmlContent: `
            <div style="font-family: Arial, sans-serif; max-width: 500px; margin: auto; padding: 25px; border: 1px solid #ddd; border-radius: 10px;">

              <h2>Welcome to Adidas Store!</h2>

              <p>Hello ${safeName},</p>

              <p>Thank you for registering. Use the verification code below to verify your email address.</p>

              <h1 style="letter-spacing: 8px; text-align: center; padding: 20px; background: #f4f4f4;">
                ${safeOTP}
              </h1>

              <p>Your verification code expires in 10 minutes.</p>

              <p>If you did not request this code, you can ignore this email.</p>

              <hr />

              <p style="font-size: 12px; color: #777;">
                Adidas Store - Account Security
              </p>

            </div>
          `,

        textContent: `
            Welcome to Adidas Store!

            Hello ${firstName || "Customer"},

            Your verification code is: ${otp}

            This code expires in 10 minutes.

            If you did not request this code, ignore this email.
          `,
      }),
    });

    if (!response.ok) {
      const error = await response.text();

      throw new Error(`Brevo API error (${response.status}): ${error}`);
    }

    const result = await response.json();

    return result;
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("Brevo email request timed out");
    }

    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
