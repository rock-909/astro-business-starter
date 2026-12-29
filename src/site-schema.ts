import {
  boolean,
  discriminatedUnion,
  email,
  enum as zEnum,
  literal,
  number,
  object,
  prettifyError,
  record,
  string,
  union,
  type ZodType,
  type output,
} from 'astro/zod';
import { locales } from './site-routes.ts';

// 只校验格式：留空即不展示，占位判断只在上线门禁里做。
const blankOr = (schema: ZodType<string>) => union([schema, literal('')]).optional();

const httpsUrl = string().refine((value) => {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}, 'must be an https URL');

// 留空表示不展示；纯空白既不是"留空"也不是可展示的文字。
const notWhitespaceOnly = string().refine(
  (value) => value === '' || value.trim() !== '',
  'must not be whitespace only',
);
const nonBlankString = string().refine((value) => value.trim() !== '', 'must not be blank');

const rootRelativePath = string().regex(/^\/(?!\/)[^\s\\]+$/u, 'must be a root-relative path');

const phone = string()
  .regex(/^\+?[\d\s().-]{7,25}$/u, 'must be a phone number')
  .refine((value) => (value.match(/\d/gu) ?? []).length >= 7, 'too few digits');

// wa.me 只认带国家码的号码：要求 + 开头，E.164 最多 15 位数字。
const WHATSAPP_MIN_DIGITS = 8;
const E164_MAX_DIGITS = 15;
const whatsapp = string()
  .regex(/^\+[1-9][\d\s().-]{6,24}$/u, 'must be an international number')
  .refine((value) => {
    const digits = (value.match(/\d/gu) ?? []).length;
    return digits >= WHATSAPP_MIN_DIGITS && digits <= E164_MAX_DIGITS;
  }, 'must have 8-15 digits');

const readyLogo = object({
  status: literal('ready'),
  horizontal: rootRelativePath,
  width: number().int().positive(),
  height: number().int().positive(),
  invertInDark: boolean().optional(),
});

const siteIdentitySchema = object({
  name: notWhitespaceOnly,
  description: notWhitespaceOnly,
  seo: object({
    titleTemplate: notWhitespaceOnly,
    defaultTitle: notWhitespaceOnly,
    defaultDescription: notWhitespaceOnly,
  }),
  company: object({
    name: notWhitespaceOnly.optional(),
    // No current-year cap: workerd's module-scope clock reads 1970. Readiness checks it.
    established: number().int().positive().optional(),
    location: object({
      address: notWhitespaceOnly.optional(),
      city: notWhitespaceOnly.optional(),
      country: notWhitespaceOnly.optional(),
    }).optional(),
  }).optional(),
  contact: object({
    email: blankOr(email()),
    phone: blankOr(phone),
    whatsapp: blankOr(whatsapp),
  }),
  social: object({
    linkedin: blankOr(httpsUrl),
    twitter: blankOr(httpsUrl),
  }),
  brandAssets: object({
    ogImage: union([rootRelativePath, httpsUrl]),
    favicon: union([rootRelativePath, httpsUrl]),
    logo: discriminatedUnion('status', [
      readyLogo,
      object({ status: literal('pending') }),
    ]).optional(),
  }),
  readiness: object({
    ownerConfirmedIdentity: boolean(),
    // One approval per registered language, no more and no fewer.
    legalReviewed: record(zEnum(locales), boolean()),
  }).optional(),
});

export type SiteIdentity = output<typeof siteIdentitySchema>;

export function assertValidSiteConfig(config: object): SiteIdentity {
  const result = siteIdentitySchema.safeParse(config);
  if (!result.success) {
    throw new Error(`Invalid site config:\n${prettifyError(result.error)}`);
  }
  return result.data;
}

const navMenuLabelsSchema = object({
  label: string(),
  groups: record(string(), string()),
  links: record(string(), string()).optional(),
});

const messagesSchema = object({
  theme: object({
    system: string(),
    light: string(),
    dark: string(),
  }),
  accessibility: object({
    skipToContent: string(),
    mainNavigation: string(),
    themeSelector: string(),
    opensInNewTab: string(),
    footerNavigation: string(),
    openMenu: string(),
    closeMenu: string(),
    mobileNavigation: string(),
    language: string(),
  }),
  cookie: object({
    title: string(),
    description: string(),
    analytics: string(),
    advertising: string(),
    learnMore: string(),
    acceptAll: string(),
    saveChoices: string(),
    customize: string(),
    rejectAll: string(),
    settings: string(),
  }),
  languageSuggestion: object({
    label: string(),
    message: string(),
    switchAction: string(),
    dismiss: string(),
  }),
  'structured-data': object({
    website: object({
      description: string(),
    }),
  }),
  errors: object({
    notFound: object({
      title: string(),
      description: string(),
      goHome: string(),
    }),
  }),
  legal: object({
    tableOfContents: string(),
    faq: string(),
  }),
  navigation: object({
    home: string(),
    contactSales: string(),
    language: string(),
    siteDescription: string().optional(),
    menus: record(string(), navMenuLabelsSchema).optional(),
  }),
  footer: object({
    columns: object({
      navigation: string(),
      support: string(),
      social: string(),
    }),
    sections: object({
      navigation: object({
        home: string(),
        contact: string(),
      }).catchall(string()),
      support: object({
        privacy: string(),
        terms: string(),
      }).catchall(string()),
    }),
  }),
  home: object({
    metadata: object({
      title: string(),
      description: string(),
    }),
    title: string(),
    description: string(),
    contactLink: string(),
  }),
  contact: object({
    panel: object({
      contactTitle: string(),
    }),
  }),
  inquiry: object({
    form: object({
      optional: string(),
      fullName: string(),
      email: string(),
      message: string(),
      messageHint: string(),
      messageCounter: string(),
      submit: string(),
      submitting: string(),
      submitHelper: object({
        verificationLoading: string(),
        verificationRequired: string(),
        verificationExpired: string(),
        verificationUnavailable: string(),
        cooldown: string(),
      }),
      draft: object({
        restored: nonBlankString,
        discard: nonBlankString,
        discardFailed: nonBlankString.optional(),
      }).optional(),
      success: string(),
      referenceLabel: string(),
      statusPrefix: object({
        success: string(),
        warning: string(),
        error: string(),
      }),
      privacyNotice: string(),
      noJsExplanation: string(),
      noJsEmailPrefix: string(),
      contactAriaLabel: string(),
      turnstile: object({
        loading: string(),
        unavailable: string(),
        loadFailed: string(),
        expired: string(),
        retry: string(),
        rescueAfterEmail: string(),
      }),
      errors: object({
        fieldSummary: string(),
        securitySummary: string(),
        verificationUnavailable: nonBlankString.optional(),
        fullName: object({
          required: string(),
          invalid: string(),
          tooLong: string(),
        }),
        email: object({
          required: string(),
          invalid: string(),
          tooLong: string(),
        }),
        message: object({
          invalid: string(),
          tooLong: string(),
        }),
        rateLimitSummary: string(),
        rateLimitReady: string().optional(),
      }),
      website: string(),
      unknown: string(),
      unknownNoEmail: string(),
      localePending: string(),
      localeStorageUnavailable: string(),
    }).refine(
      ({ errors, submitHelper }) =>
        Boolean(
          errors.verificationUnavailable?.trim() ||
          submitHelper.verificationUnavailable.trim() ||
          errors.securitySummary.trim(),
        ),
      {
        path: ['errors', 'verificationUnavailable'],
        message:
          'Provide non-blank copy in errors.verificationUnavailable, submitHelper.verificationUnavailable or errors.securitySummary',
      },
    ),
  }),
  experiment: object({
    label: string(),
    description: string(),
  }),
});

export type Messages = output<typeof messagesSchema>;

export function assertValidMessages(locale: string, data: unknown): Messages {
  const result = messagesSchema.safeParse(data);
  if (!result.success) {
    throw new Error(`Invalid messages for "${locale}":\n${prettifyError(result.error)}`);
  }
  return result.data;
}
