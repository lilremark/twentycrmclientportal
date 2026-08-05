"use server";

import { revalidatePath } from "next/cache";

import { eq } from "drizzle-orm";
import { z } from "zod";

import { requireAdmin, requireSession } from "@/lib/access";
import { invalidateAuthCache } from "@/lib/auth";
import {
  APPLICATION_SETTINGS_ID,
  getApplicationSettings,
} from "@/lib/application-settings";
import { writeAuditEvent } from "@/lib/audit";
import { db } from "@/lib/db";
import { applicationSettings, user } from "@/lib/db/schema";
import {
  getAdminIntegrationSettingsSummary,
  getSmtpIntegrationSettings,
} from "@/lib/integration-settings";
import {
  createSmtpTransport,
  formatSmtpError,
  validateSmtpEncryptionMode,
} from "@/lib/smtp";
import {
  deleteDatabaseProfileImage,
  saveDatabaseProfileImage,
} from "@/lib/profile-images";
import { testTwentyConnection } from "@/lib/twenty/client";
import { clearTwentyReadCache } from "@/lib/twenty/cache";
import { normalizeTwentyBaseUrl } from "@/lib/twenty/url";
import {
  deleteUploadedFile,
  isLocalUploadReference,
  saveUploadedImage,
  saveUploadedPngBackground,
} from "@/lib/uploads";
import { isHttpUrl } from "@/lib/url-security";

export type SettingsActionState = {
  status: "idle" | "success" | "error";
  message: string;
};

const imageReferenceSchema = z
  .union([
    z.literal(""),
    z.url().refine(isHttpUrl, "Image URLs must use HTTP or HTTPS."),
    z.string().regex(/^\/api\/uploads\/[A-Za-z0-9-_.]+$/),
  ])
  .transform((value) => value || null);

const profileSchema = z.object({
  name: z.string().trim().min(2).max(80),
});

const applicationSettingsSchema = z.object({
  brandName: z.string().trim().min(1).max(80),
  brandLogoUrl: imageReferenceSchema,
  loginBackgroundUrl: imageReferenceSchema,
  primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  iconColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  portalTitle: z.string().trim().min(1).max(100),
  portalDescription: z.string().trim().min(1).max(240),
  supportEmail: z
    .union([z.literal(""), z.email()])
    .transform((value) => value || null),
});

const smtpSettingsSchema = z.object({
  smtpHost: z.string().trim().optional().or(z.literal("")),
  smtpPort: z.coerce.number().int().positive().default(587),
  smtpSecure: z
    .union([z.literal("on"), z.literal("true"), z.literal("false"), z.null()])
    .optional()
    .transform((value) => value === "on" || value === "true"),
  smtpUser: z.string().trim().optional().or(z.literal("")),
  smtpPassword: z.string().optional().or(z.literal("")),
  smtpFrom: z.string().trim().optional().or(z.literal("")),
  testEmail: z.union([z.literal(""), z.email()]).optional(),
});

const invitationEmailTemplateSchema = z.object({
  invitationEmailSubject: z
    .string()
    .trim()
    .min(1, "Enter an invitation email subject.")
    .max(160)
    .refine((value) => !/[\r\n]/.test(value), {
      message: "The invitation subject must be a single line.",
    }),
  invitationEmailHtml: z
    .string()
    .trim()
    .min(1, "Enter an invitation email HTML template.")
    .max(200_000)
    .refine((value) => value.includes("{{invite_url}}"), {
      message: "The template must include {{invite_url}}.",
    }),
});

const twentySettingsSchema = z.object({
  twentyBaseUrl: z.string().trim(),
  twentyAutoFormatUrl: z
    .union([z.literal("on"), z.literal("true"), z.literal("false"), z.null()])
    .optional()
    .transform((value) => value === "on" || value === "true"),
  twentyApiKey: z.string().optional().or(z.literal("")),
  twentyWebhookSecret: z.string().optional().or(z.literal("")),
});

const optionalUrl = z
  .string()
  .trim()
  .refine((value) => !value || isHttpUrl(value), {
    message: "Enter a valid HTTP or HTTPS URL.",
  });

const ssoSettingsSchema = z.object({
  googleOauthEnabled: z
    .union([z.literal("on"), z.literal("true"), z.literal("false"), z.null()])
    .optional()
    .transform((value) => value === "on" || value === "true"),
  googleOauthClientId: z.string().trim().optional().or(z.literal("")),
  googleOauthClientSecret: z.string().optional().or(z.literal("")),
  googleOauthHostedDomain: z.string().trim().optional().or(z.literal("")),
  customOauthEnabled: z
    .union([z.literal("on"), z.literal("true"), z.literal("false"), z.null()])
    .optional()
    .transform((value) => value === "on" || value === "true"),
  customOauthName: z.string().trim().min(1).max(80),
  customOauthClientId: z.string().trim().optional().or(z.literal("")),
  customOauthClientSecret: z.string().optional().or(z.literal("")),
  customOauthDiscoveryUrl: optionalUrl,
  customOauthAuthorizationUrl: optionalUrl,
  customOauthTokenUrl: optionalUrl,
  customOauthUserInfoUrl: optionalUrl,
  customOauthIssuer: optionalUrl,
  customOauthScopes: z.string().trim().min(1),
  customOauthPkce: z
    .union([z.literal("on"), z.literal("true"), z.literal("false"), z.null()])
    .optional()
    .transform((value) => value === "on" || value === "true"),
});

export async function updateProfileAction(
  _previousState: SettingsActionState,
  formData: FormData,
): Promise<SettingsActionState> {
  const current = await requireSession();
  const parsed = profileSchema.safeParse({
    name: formData.get("name"),
  });

  if (!parsed.success) {
    return {
      status: "error",
      message: parsed.error.issues[0]?.message ?? "Check the profile fields.",
    };
  }

  const previousImage = current.user.image;
  let image = previousImage;
  try {
    const uploadedImage = await saveDatabaseProfileImage(
      current.user.id,
      formData.get("imageFile") as File | null,
    );
    if (uploadedImage) image = uploadedImage;
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : "Upload failed.",
    };
  }

  await db
    .update(user)
    .set({
      name: parsed.data.name,
      image,
      updatedAt: new Date(),
    })
    .where(eq(user.id, current.user.id));
  if (
    isLocalUploadReference(previousImage) &&
    previousImage !== image
  ) {
    await deleteUploadedFile(previousImage);
  }

  revalidatePath("/admin", "layout");
  revalidatePath("/portal", "layout");

  return { status: "success", message: "Profile updated." };
}

export async function updateApplicationSettingsAction(
  _previousState: SettingsActionState,
  formData: FormData,
): Promise<SettingsActionState> {
  const current = await requireAdmin();
  const parsed = applicationSettingsSchema.safeParse({
    brandName: formData.get("brandName"),
    brandLogoUrl: formData.get("brandLogoUrl"),
    loginBackgroundUrl: formData.get("loginBackgroundUrl"),
    primaryColor: formData.get("primaryColor"),
    iconColor: formData.get("iconColor"),
    portalTitle: formData.get("portalTitle"),
    portalDescription: formData.get("portalDescription"),
    supportEmail: formData.get("supportEmail"),
  });

  if (!parsed.success) {
    return {
      status: "error",
      message: parsed.error.issues[0]?.message ?? "Check the branding fields.",
    };
  }

  const before = await getApplicationSettings();
  let brandLogoUrl =
    parsed.data.brandLogoUrl ??
    (isLocalUploadReference(before.brandLogoUrl)
      ? before.brandLogoUrl
      : null);
  let loginBackgroundUrl =
    parsed.data.loginBackgroundUrl ??
    (isLocalUploadReference(before.loginBackgroundUrl)
      ? before.loginBackgroundUrl
      : null);
  try {
    const uploadedLogo = await saveUploadedImage(
      formData.get("brandLogoFile") as File | null,
    );
    const uploadedBackground = await saveUploadedPngBackground(
      formData.get("loginBackgroundFile") as File | null,
    );
    if (uploadedLogo) brandLogoUrl = uploadedLogo;
    if (uploadedBackground) loginBackgroundUrl = uploadedBackground;
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : "Logo upload failed.",
    };
  }

  await db
    .insert(applicationSettings)
    .values({
      id: APPLICATION_SETTINGS_ID,
      ...parsed.data,
      brandLogoUrl,
      loginBackgroundUrl,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: applicationSettings.id,
      set: {
        ...parsed.data,
        brandLogoUrl,
        loginBackgroundUrl,
        updatedAt: new Date(),
      },
    });
  if (
    isLocalUploadReference(before.brandLogoUrl) &&
    before.brandLogoUrl !== brandLogoUrl
  ) {
    await deleteUploadedFile(before.brandLogoUrl);
  }
  if (
    isLocalUploadReference(before.loginBackgroundUrl) &&
    before.loginBackgroundUrl !== loginBackgroundUrl
  ) {
    await deleteUploadedFile(before.loginBackgroundUrl);
  }

  await writeAuditEvent({
    actorUserId: current.user.id,
    action: "application.settings.update",
    status: "success",
    before,
    after: { ...parsed.data, brandLogoUrl, loginBackgroundUrl },
  });

  revalidateBranding();

  return { status: "success", message: "Application settings updated." };
}

export async function removeProfileImageAction() {
  const current = await requireSession();
  await db
    .update(user)
    .set({ image: null, updatedAt: new Date() })
    .where(eq(user.id, current.user.id));
  await deleteUploadedFile(current.user.image);
  await deleteDatabaseProfileImage(current.user.id);
  revalidatePath("/admin", "layout");
  revalidatePath("/portal", "layout");
}

export async function removeBrandLogoAction() {
  const current = await requireAdmin();
  const before = await getApplicationSettings();
  await db
    .update(applicationSettings)
    .set({ brandLogoUrl: null, updatedAt: new Date() })
    .where(eq(applicationSettings.id, APPLICATION_SETTINGS_ID));
  await deleteUploadedFile(before.brandLogoUrl);
  await writeAuditEvent({
    actorUserId: current.user.id,
    action: "application.brand-logo.delete",
    status: "success",
    before: { brandLogoUrl: before.brandLogoUrl },
  });
  revalidateBranding();
}

export async function removeLoginBackgroundAction() {
  const current = await requireAdmin();
  const before = await getApplicationSettings();
  await db
    .update(applicationSettings)
    .set({ loginBackgroundUrl: null, updatedAt: new Date() })
    .where(eq(applicationSettings.id, APPLICATION_SETTINGS_ID));
  await deleteUploadedFile(before.loginBackgroundUrl);
  await writeAuditEvent({
    actorUserId: current.user.id,
    action: "application.login-background.delete",
    status: "success",
    before: { loginBackgroundUrl: before.loginBackgroundUrl },
  });
  revalidateBranding();
}

function revalidateBranding() {
  revalidatePath("/admin", "layout");
  revalidatePath("/portal", "layout");
  revalidatePath("/login");
  revalidatePath("/forgot-password");
  revalidatePath("/reset-password");
}

export async function updateTwentySettingsAction(
  _previousState: SettingsActionState,
  formData: FormData,
): Promise<SettingsActionState> {
  const current = await requireAdmin();
  const parsed = twentySettingsSchema.safeParse({
    twentyBaseUrl: formData.get("twentyBaseUrl"),
    twentyAutoFormatUrl: formData.get("twentyAutoFormatUrl"),
    twentyApiKey: formData.get("twentyApiKey"),
    twentyWebhookSecret: formData.get("twentyWebhookSecret"),
  });
  if (!parsed.success) {
    return {
      status: "error",
      message:
        parsed.error.issues[0]?.message ?? "Check the Twenty CRM fields.",
    };
  }
  const existing = await getAdminIntegrationSettingsSummary();
  let twentyBaseUrl: string | null = null;
  if (parsed.data.twentyBaseUrl) {
    try {
      twentyBaseUrl = parsed.data.twentyAutoFormatUrl
        ? normalizeTwentyBaseUrl(parsed.data.twentyBaseUrl)
        : /^[a-z][a-z0-9+.-]*:\/\//i.test(parsed.data.twentyBaseUrl)
          ? parsed.data.twentyBaseUrl
          : `https://${parsed.data.twentyBaseUrl}`;
      new URL(twentyBaseUrl);
    } catch {
      return { status: "error", message: "Enter a valid Twenty CRM URL." };
    }
  }
  const set = {
    twentyBaseUrl,
    twentyAutoFormatUrl: parsed.data.twentyAutoFormatUrl,
    twentyApiKey:
      parsed.data.twentyApiKey?.trim() || (existing.hasTwentyApiKey ? undefined : null),
    twentyWebhookSecret:
      parsed.data.twentyWebhookSecret?.trim() ||
      (existing.hasTwentyWebhookSecret ? undefined : null),
    updatedAt: new Date(),
  };

  await db
    .insert(applicationSettings)
    .values({
      id: APPLICATION_SETTINGS_ID,
      brandName: "Twenty Portal",
      primaryColor: "#3157d5",
      portalTitle: "Client portal",
      portalDescription: "Secure access to the records shared with your team.",
      ...Object.fromEntries(
        Object.entries(set).filter(([, value]) => value !== undefined),
      ),
    })
    .onConflictDoUpdate({
      target: applicationSettings.id,
      set: Object.fromEntries(
        Object.entries(set).filter(([, value]) => value !== undefined),
      ),
    });

  await writeAuditEvent({
    actorUserId: current.user.id,
    action: "integration.twenty.update",
    status: "success",
    metadata: {
      twentyBaseUrl: parsed.data.twentyBaseUrl || null,
      twentyAutoFormatUrl: parsed.data.twentyAutoFormatUrl,
      apiKeyChanged: Boolean(parsed.data.twentyApiKey?.trim()),
      webhookSecretChanged: Boolean(parsed.data.twentyWebhookSecret?.trim()),
    },
  });
  clearTwentyReadCache();
  revalidatePath("/admin/settings");
  return { status: "success", message: "Twenty CRM settings saved." };
}

export async function testTwentySettingsAction(): Promise<SettingsActionState> {
  await requireAdmin();
  try {
    await testTwentyConnection();
    return { status: "success", message: "Twenty CRM connection succeeded." };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : "Connection failed.",
    };
  }
}

export async function updateSmtpSettingsAction(
  _previousState: SettingsActionState,
  formData: FormData,
): Promise<SettingsActionState> {
  const current = await requireAdmin();
  const parsed = smtpSettingsSchema.safeParse({
    smtpHost: formData.get("smtpHost"),
    smtpPort: formData.get("smtpPort"),
    smtpSecure: formData.get("smtpSecure"),
    smtpUser: formData.get("smtpUser"),
    smtpPassword: formData.get("smtpPassword"),
    smtpFrom: formData.get("smtpFrom"),
  });
  if (!parsed.success) {
    return {
      status: "error",
      message: parsed.error.issues[0]?.message ?? "Check the SMTP fields.",
    };
  }
  if (parsed.data.smtpHost) {
    try {
      validateSmtpEncryptionMode({
        port: parsed.data.smtpPort,
        secure: parsed.data.smtpSecure,
      });
    } catch (error) {
      return { status: "error", message: formatSmtpError(error) };
    }
  }

  const existing = await getAdminIntegrationSettingsSummary();
  const set = {
    smtpHost: parsed.data.smtpHost || null,
    smtpPort: parsed.data.smtpPort,
    smtpSecure: parsed.data.smtpSecure,
    smtpUser: parsed.data.smtpUser || null,
    smtpPassword:
      parsed.data.smtpPassword?.trim() ||
      (existing.hasSmtpPassword ? undefined : null),
    smtpFrom: parsed.data.smtpFrom || null,
    updatedAt: new Date(),
  };

  await db
    .insert(applicationSettings)
    .values({
      id: APPLICATION_SETTINGS_ID,
      brandName: "Twenty Portal",
      primaryColor: "#3157d5",
      portalTitle: "Client portal",
      portalDescription: "Secure access to the records shared with your team.",
      ...Object.fromEntries(
        Object.entries(set).filter(([, value]) => value !== undefined),
      ),
    })
    .onConflictDoUpdate({
      target: applicationSettings.id,
      set: Object.fromEntries(
        Object.entries(set).filter(([, value]) => value !== undefined),
      ),
    });

  await writeAuditEvent({
    actorUserId: current.user.id,
    action: "integration.smtp.update",
    status: "success",
    metadata: {
      host: parsed.data.smtpHost || null,
      passwordChanged: Boolean(parsed.data.smtpPassword?.trim()),
    },
  });
  revalidatePath("/admin/settings");
  return { status: "success", message: "SMTP settings saved." };
}

export async function testSmtpSettingsAction(
  _previousState: SettingsActionState,
  formData: FormData,
): Promise<SettingsActionState> {
  await requireAdmin();
  const testEmail = z.email().safeParse(formData.get("testEmail"));
  if (!testEmail.success) {
    return { status: "error", message: "Enter a valid test email address." };
  }
  const settings = await getSmtpIntegrationSettings();
  if (!settings) {
    return { status: "error", message: "SMTP is not configured." };
  }
  try {
    const transporter = createSmtpTransport(settings);
    try {
      await transporter.sendMail({
        from: settings.from,
        to: testEmail.data,
        subject: "Twenty Client Portal SMTP test",
        text: "SMTP is configured correctly.",
        html: "<p>SMTP is configured correctly.</p>",
      });
    } finally {
      transporter.close();
    }
    return { status: "success", message: "Test email sent." };
  } catch (error) {
    return {
      status: "error",
      message: formatSmtpError(error),
    };
  }
}

export async function updateSsoSettingsAction(
  _previousState: SettingsActionState,
  formData: FormData,
): Promise<SettingsActionState> {
  const current = await requireAdmin();
  const parsed = ssoSettingsSchema.safeParse({
    googleOauthEnabled: formData.get("googleOauthEnabled"),
    googleOauthClientId: formData.get("googleOauthClientId"),
    googleOauthClientSecret: formData.get("googleOauthClientSecret"),
    googleOauthHostedDomain: formData.get("googleOauthHostedDomain"),
    customOauthEnabled: formData.get("customOauthEnabled"),
    customOauthName: formData.get("customOauthName"),
    customOauthClientId: formData.get("customOauthClientId"),
    customOauthClientSecret: formData.get("customOauthClientSecret"),
    customOauthDiscoveryUrl: formData.get("customOauthDiscoveryUrl"),
    customOauthAuthorizationUrl: formData.get("customOauthAuthorizationUrl"),
    customOauthTokenUrl: formData.get("customOauthTokenUrl"),
    customOauthUserInfoUrl: formData.get("customOauthUserInfoUrl"),
    customOauthIssuer: formData.get("customOauthIssuer"),
    customOauthScopes: formData.get("customOauthScopes"),
    customOauthPkce: formData.get("customOauthPkce"),
  });
  if (!parsed.success) {
    return {
      status: "error",
      message: parsed.error.issues[0]?.message ?? "Check the SSO fields.",
    };
  }

  const existing = await getAdminIntegrationSettingsSummary();
  const googleSecret =
    parsed.data.googleOauthClientSecret?.trim() ||
    (existing.hasGoogleOauthClientSecret ? undefined : null);
  const customSecret =
    parsed.data.customOauthClientSecret?.trim() ||
    (existing.hasCustomOauthClientSecret ? undefined : null);

  if (
    parsed.data.googleOauthEnabled &&
    (!parsed.data.googleOauthClientId ||
      (!googleSecret && !existing.hasGoogleOauthClientSecret))
  ) {
    return {
      status: "error",
      message: "Google SSO requires a client ID and client secret.",
    };
  }
  if (parsed.data.customOauthEnabled) {
    if (
      !parsed.data.customOauthClientId ||
      (!customSecret && !existing.hasCustomOauthClientSecret)
    ) {
      return {
        status: "error",
        message: "Custom OAuth requires a client ID and client secret.",
      };
    }
    if (
      !parsed.data.customOauthDiscoveryUrl &&
      (!parsed.data.customOauthAuthorizationUrl ||
        !parsed.data.customOauthTokenUrl)
    ) {
      return {
        status: "error",
        message:
          "Add an OpenID discovery URL or both authorization and token URLs.",
      };
    }
  }

  const set = {
    googleOauthEnabled: parsed.data.googleOauthEnabled,
    googleOauthClientId: parsed.data.googleOauthClientId || null,
    googleOauthClientSecret: googleSecret,
    googleOauthHostedDomain: parsed.data.googleOauthHostedDomain || null,
    customOauthEnabled: parsed.data.customOauthEnabled,
    customOauthName: parsed.data.customOauthName,
    customOauthClientId: parsed.data.customOauthClientId || null,
    customOauthClientSecret: customSecret,
    customOauthDiscoveryUrl: parsed.data.customOauthDiscoveryUrl || null,
    customOauthAuthorizationUrl:
      parsed.data.customOauthAuthorizationUrl || null,
    customOauthTokenUrl: parsed.data.customOauthTokenUrl || null,
    customOauthUserInfoUrl: parsed.data.customOauthUserInfoUrl || null,
    customOauthIssuer: parsed.data.customOauthIssuer || null,
    customOauthScopes: parsed.data.customOauthScopes,
    customOauthPkce: parsed.data.customOauthPkce,
    updatedAt: new Date(),
  };
  const persistedSet = Object.fromEntries(
    Object.entries(set).filter(([, value]) => value !== undefined),
  );

  await db
    .insert(applicationSettings)
    .values({
      id: APPLICATION_SETTINGS_ID,
      brandName: "Twenty Portal",
      primaryColor: "#3157d5",
      portalTitle: "Client portal",
      portalDescription: "Secure access to the records shared with your team.",
      ...persistedSet,
    })
    .onConflictDoUpdate({
      target: applicationSettings.id,
      set: persistedSet,
    });

  invalidateAuthCache();
  await writeAuditEvent({
    actorUserId: current.user.id,
    action: "integration.sso.update",
    status: "success",
    metadata: {
      googleEnabled: parsed.data.googleOauthEnabled,
      googleSecretChanged: Boolean(
        parsed.data.googleOauthClientSecret?.trim(),
      ),
      customEnabled: parsed.data.customOauthEnabled,
      customSecretChanged: Boolean(
        parsed.data.customOauthClientSecret?.trim(),
      ),
    },
  });
  revalidatePath("/admin/settings");
  revalidatePath("/login");
  return { status: "success", message: "Single sign-on settings saved." };
}

export async function updateInvitationEmailTemplateAction(
  _previousState: SettingsActionState,
  formData: FormData,
): Promise<SettingsActionState> {
  const current = await requireAdmin();
  const parsed = invitationEmailTemplateSchema.safeParse({
    invitationEmailSubject: formData.get("invitationEmailSubject"),
    invitationEmailHtml: formData.get("invitationEmailHtml"),
  });
  if (!parsed.success) {
    return {
      status: "error",
      message:
        parsed.error.issues[0]?.message ??
        "Check the invitation email template.",
    };
  }

  const before = await getApplicationSettings();
  await db
    .insert(applicationSettings)
    .values({
      id: APPLICATION_SETTINGS_ID,
      brandName: "Twenty Portal",
      primaryColor: "#3157d5",
      portalTitle: "Client portal",
      portalDescription: "Secure access to the records shared with your team.",
      ...parsed.data,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: applicationSettings.id,
      set: {
        ...parsed.data,
        updatedAt: new Date(),
      },
    });

  await writeAuditEvent({
    actorUserId: current.user.id,
    action: "application.invitation-email.update",
    status: "success",
    metadata: {
      previousCustomized: Boolean(
        before.invitationEmailSubject || before.invitationEmailHtml,
      ),
      templateLength: parsed.data.invitationEmailHtml.length,
    },
  });
  revalidatePath("/admin/settings");
  return { status: "success", message: "Invitation email template saved." };
}

export async function resetInvitationEmailTemplateAction(): Promise<SettingsActionState> {
  const current = await requireAdmin();
  await db
    .update(applicationSettings)
    .set({
      invitationEmailSubject: null,
      invitationEmailHtml: null,
      updatedAt: new Date(),
    })
    .where(eq(applicationSettings.id, APPLICATION_SETTINGS_ID));
  await writeAuditEvent({
    actorUserId: current.user.id,
    action: "application.invitation-email.reset",
    status: "success",
  });
  revalidatePath("/admin/settings");
  return {
    status: "success",
    message: "The branding-aware default invitation template is active.",
  };
}
