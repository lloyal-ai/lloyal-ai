/**
 * What a harness has to tell a packager, and why none of it is the developer's to remember.
 *
 * Packaging an ordinary Electron app is a handful of obvious fields. Packaging one with a resident
 * model is not: the native runtime has to be unpacked from the archive or it cannot load, the engine
 * is the project's own compiled cli rather than a dependency so it has to be told to travel, the
 * prompts are read with plain `fs` at every render so they cannot live inside the archive either,
 * and the disk image needs notarizing in its own right or Gatekeeper rejects it on download. Each of
 * those is invisible until something fails a long way from its cause.
 *
 * So the machinery lives here and the project keeps only what is genuinely its own: its name, its
 * bundle identifier and its icon. A project that later needs more can take a copy and spread this
 * over it, which is the one place a change in the native runtime still reaches them.
 *
 * Proven against `reasoning.run.desktop`, which ships a signed, notarized dmg on this shape.
 */

import { execFileSync } from 'node:child_process';

/** The hardened-runtime exemptions a harness needs, and nothing else.
 *
 *  JIT and unsigned executable memory are the model itself — V8 and the inference runtime both write
 *  and execute. Library validation goes off so the addon's sibling dylibs, which carry a different
 *  signature or none, can load at all. Without these an app notarizes and then dies on launch.
 *  Audio input lets a signed app ask for the microphone; without it dictation is refused silently. */
export const ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.cs.disable-library-validation</key>
  <true/>
  <key>com.apple.security.device.audio-input</key>
  <true/>
</dict>
</plist>
`;

/** What macOS shows when the app first asks for the microphone; required, or the request is refused. */
export const MICROPHONE_USAGE = 'The microphone is used to dictate into the composer. Audio stays on this machine unless the harness is served elsewhere.';

/** Whether this machine can sign, and whether it can also notarize. */
export interface Signing {
  sign: boolean;
  notarize: boolean;
}

/**
 * What a build will do about signing: the ASKING is the caller's, the secrets are the environment's.
 *
 * Intent cannot be inferred from the environment, and inferring it is how an artifact comes out
 * unsigned while everyone believes otherwise — a variable left over from another project is enough.
 * So nothing is signed unless it was asked for, and something asked for and not possible is refused
 * ({@link distributionRefusal}) rather than quietly downgraded.
 *
 * The two fields always agree today, because notarizing without signing is not a state that exists:
 * Apple's notary service only accepts a submission already signed with a Developer ID. They stay
 * two because they drive two different keys, and because Windows signs and never notarizes.
 */
export function signingFrom(env: NodeJS.ProcessEnv, asked: boolean): Signing {
  const able = asked && hasCertificate(env) && notaryRoute(env) !== null;
  return { sign: able, notarize: able };
}

/**
 * Is there a Developer ID to sign with?
 *
 * `||`, never `??`. A variable that is SET AND EMPTY is the ordinary shape of an absent CI secret —
 * `CSC_LINK: ${{ secrets.CSC_LINK }}` interpolates to `''` when the secret is not there — and `??`
 * treats that as a value, so an empty CSC_LINK would mask a perfectly good CSC_NAME. The packager
 * reads these the same way, and the two must agree.
 */
export const hasCertificate = (env: NodeJS.ProcessEnv): boolean => Boolean(env.CSC_LINK || env.CSC_NAME);

/**
 * Could this machine produce a distributable artifact if it were asked to?
 *
 * It is the checklist being complete, and nothing else. `hasCertificate` only asked whether
 * `CSC_NAME` was SET, so a name matching nothing installed read as ready — and the unsigned report
 * would tell a reader to run `--notarize`, which then refused. Re-deriving the rule here is what
 * let the two drift, so this asks the refusal's own question instead of a similar one.
 */
export const canDistribute = (env: NodeJS.ProcessEnv, identities: readonly DeveloperIdentity[]): boolean =>
  signingChecklist(env, identities).every((step) => step.done);

/** A Developer ID Application certificate this Mac can sign with. */
export interface DeveloperIdentity {
  /** The name WITHOUT the `Developer ID Application:` prefix — what `CSC_NAME` wants. */
  readonly name: string;
  /** The team, which `notarytool store-credentials` also wants, so it is never looked up twice. */
  readonly teamId: string;
}

/**
 * The Developer ID certificates already installed here.
 *
 * Asked of the machine rather than of the reader. Both values a signing setup needs are sitting in
 * the keychain, and the alternative is a message that tells somebody to go and find a string it
 * could have printed. It also disambiguates: an `Apple Development:` certificate sits beside the
 * Developer ID one and is the wrong answer, so matching on the prefix is the whole check.
 *
 * Never throws. No `security`, no keychain, a non-zero exit or unreadable output all mean the same
 * thing — nothing found — and the refusal falls back to describing what to obtain.
 */
export function developerIdentities(
  run: () => string = () => execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' }),
): DeveloperIdentity[] {
  let out: string;
  try {
    out = run();
  } catch {
    return [];
  }
  return [...out.matchAll(/"Developer ID Application: (.+?) \((\w+)\)"/g)]
    .map((m) => ({ name: `${m[1]} (${m[2]})`, teamId: m[2] }));
}

/** One thing a distributable build needs, and whether it is here. */
export interface SigningStep {
  readonly done: boolean;
  readonly title: string;
  /** Lines shown under an unfinished step: what to run, or what to paste. */
  readonly detail: readonly string[];
}

/** The profile name suggested when there is none — short, and its own reminder of what made it. */
export const PROFILE = 'lloyal';

/**
 * What a distributable build needs, each marked with whether it is here.
 *
 * **Every tick is something this read, never something it inferred.** Two come from the keychain
 * and the environment; nothing is deduced from something else being true. That rule is what decides
 * the steps: membership of the Apple Developer Program is not a row, because owning a certificate
 * only implies it, and a stored notary profile is not a row either, because the keychain does not
 * list profiles back under any stable service — so the closest observable fact, that this project
 * NAMES one, is the row, and creating it is that row's instruction.
 *
 * Nothing here is particular to a machine. The certificate name and team come from whatever
 * `security` reports, and the placeholders stand in when it reports nothing.
 */
/** The prefix `security` prints in front of a Developer ID name, and the packager matches against. */
const DEVELOPER_ID = 'Developer ID Application: ';

/**
 * The installed certificates `CSC_NAME` selects — by the packager's rule, not a stricter one.
 *
 * electron-builder 26.15.3 does `line.includes(qualifier)` against each `security find-identity`
 * line (`codeSign/macCodeSign.js:227`), so `CSC_NAME` is a SUBSTRING selector: `Acme Pty Ltd`
 * selects `Developer ID Application: Acme Pty Ltd (T3AMID9999)` and is a supported setup. Requiring
 * the whole name here refused a configuration the packager accepts.
 *
 * `CSC_LINK` selects nothing installed: the packager imports that `.p12` into a temporary keychain
 * it makes at build time, so this Mac's certificates say nothing about it.
 */
export function selectedIdentities(
  env: NodeJS.ProcessEnv,
  identities: readonly DeveloperIdentity[],
): readonly DeveloperIdentity[] {
  if (env.CSC_LINK) return [];
  const selector = env.CSC_NAME;
  if (!selector) return identities;
  return identities.filter((i) => `${DEVELOPER_ID}${i.name}`.includes(selector));
}

/**
 * Which certificate this build will sign with, when that is knowable at all.
 *
 * Not `identities[0]`. The team printed into a `store-credentials` command has to belong to the
 * certificate the build uses, and the first one the keychain happens to list need not be it — a
 * wrong command, presented as something read from the machine, is worse than no command.
 *
 * `undefined` means exactly that: nobody knows yet, so the caller shows a placeholder or asks. A
 * selector matching SEVERAL certificates is one of those cases — the packager will pick one, but
 * which team it belongs to is not something this can claim.
 */
export function configuredIdentity(
  env: NodeJS.ProcessEnv,
  identities: readonly DeveloperIdentity[],
): DeveloperIdentity | undefined {
  const chosen = selectedIdentities(env, identities);
  return chosen.length === 1 ? chosen[0] : undefined;
}

export function signingChecklist(env: NodeJS.ProcessEnv, identities: readonly DeveloperIdentity[]): SigningStep[] {
  const cert = configuredIdentity(env, identities);
  // A certificate the packager will import is a certificate, and it is the only one a CI runner
  // ever has: there is no keychain there to find an installed one in.
  const supplied = cert === undefined && Boolean(env.CSC_LINK);
  // Named a certificate? Then THAT certificate has to be here — an unrelated one being installed
  // says nothing about the one the build will ask for. Ticking on "some identity exists" let a
  // doomed build start and fail minutes later inside the packager.
  // Presence is the packager's question — does the selector match anything installed — and it is
  // a different question from which team to print, which needs exactly one answer.
  const chosen = selectedIdentities(env, identities);
  const missing = Boolean(env.CSC_NAME) && chosen.length === 0 && !env.CSC_LINK;
  return [
    {
      done: Boolean(env.CSC_LINK) || chosen.length > 0,
      title: supplied
        ? 'A Developer ID certificate supplied as CSC_LINK, for the packager to import'
        : missing
          ? `CSC_NAME names "${env.CSC_NAME}", which is not a Developer ID certificate on this Mac`
          : cert
            ? `A Developer ID certificate on this Mac — ${cert.name}`
            : 'A Developer ID certificate on this Mac',
      detail: [
        'Needs Apple Developer Program membership (US$99/year) — a free Apple ID',
        'cannot issue one, and Apple refuses notarization without it. Enrol at',
        'developer.apple.com/programs, create the certificate under Certificates,',
        'then open the download to install it. Check it landed:',
        '  security find-identity -v -p codesigning',
      ],
    },
    {
      done: hasCertificate(env),
      title: 'That certificate named for this build, in .env.local — git already ignores it',
      detail: [`  CSC_NAME="${cert?.name ?? 'Your Name (TEAMID)'}"`],
    },
    {
      done: notaryRoute(env) !== null,
      title: 'A notary credential named there too',
      detail: [
        'A stored profile keeps the secret in your keychain. Make an app-specific',
        'password at account.apple.com, under Sign-In and Security, then once:',
        `  xcrun notarytool store-credentials ${PROFILE} \\`,
        `    --apple-id <your Apple ID> --team-id ${cert?.teamId ?? '<your Team ID>'}`,
        'and name it:',
        `  APPLE_KEYCHAIN_PROFILE=${PROFILE}`,
      ],
    },
  ];
}

/**
 * Why a distributable build cannot happen here, as where the reader has got to.
 *
 * This used to print every variable the command reads, because there was nowhere to send anybody.
 * There is now — so the CI route, which wants six of those variables and a keychain that does not
 * exist there, is one line to the page that explains it rather than half the message.
 */
export function distributionRefusal(
  env: NodeJS.ProcessEnv,
  identities: readonly DeveloperIdentity[] = [],
): string | undefined {
  const steps = signingChecklist(env, identities).map((s, i) => ({ ...s, n: i + 1 }));
  if (steps.every((s) => s.done)) return undefined;
  const found = steps.filter((s) => s.done);
  const todo = steps.filter((s) => !s.done);
  return [
    found.length === 0
      ? `--notarize needs ${steps.length} things, and none of them is here yet.`
      : `--notarize needs ${steps.length} things. ${found.length} of them ${found.length === 1 ? 'is' : 'are'} already here.`,
    ...(found.length > 0 ? ['', 'Found', ...found.map((s) => `  ${s.n} ✓  ${s.title}`)] : []),
    '',
    'Remaining',
    ...todo.flatMap((s) => [`  ${s.n}    ${s.title}`, ...s.detail.map((d) => `     ${d}`), '']),
    'Signing on CI instead, where there is no keychain: https://docs.lloyal.ai/ship',
  ].join('\n');
}

/** The three ways Apple will accept a submission. */
export type NotaryRoute = 'apple-id' | 'api-key' | 'keychain-profile';

/**
 * Which credentials this machine has, in the packager's own order of preference.
 *
 * The order is copied from it deliberately, and this is the reason: the packager notarizes the
 * APPLICATION and this command notarizes the IMAGE around it, from the same environment. If the two
 * disagreed about which credentials to use, a machine holding both an Apple ID and an API key would
 * ship an application notarized under one account inside an image notarized under another — which
 * works, and is a thing nobody would ever think to look for when it does not.
 *
 * Preferring the safer route here would not make the release safer, because the packager has already
 * used the other one by the time this runs.
 */
export function notaryRoute(env: NodeJS.ProcessEnv): NotaryRoute | null {
  // `||` for the same reason as above, and to the same end: an empty APPLE_API_KEY beside a real key
  // id and issuer must still be read as "the API key route, incompletely configured" — which `need`
  // then names — rather than falling through to a different account's credentials.
  if (env.APPLE_ID || env.APPLE_APP_SPECIFIC_PASSWORD) return 'apple-id';
  if (env.APPLE_API_KEY || env.APPLE_API_KEY_ID || env.APPLE_API_ISSUER) return 'api-key';
  if (env.APPLE_KEYCHAIN_PROFILE) return 'keychain-profile';
  return null;
}

/** What the project itself says about the application, plus where its entitlements were written. */
export interface PackagingInput extends Signing {
  /** The name a reader sees, from the project's own presentation. */
  productName: string;
  /** The bundle identifier, from the project's `ship:` block. */
  appId: string;
  /** An icon, absolute. Omitted, the packager uses Electron's — which is honest, and better than
   *  putting somebody else's mark on this app. */
  icon?: string;
  /** Where {@link ENTITLEMENTS} was written for this build. */
  entitlements: string;
}

/**
 * The packager's whole instruction, derived from what the project declares.
 *
 * Returned as data rather than written to disk: nothing about packaging needs to live in a
 * developer's repository for this to work.
 */
export function harnessPackaging(input: PackagingInput): Record<string, unknown> {
  return {
    appId: input.appId,
    productName: input.productName,
    directories: { output: 'release' },   // `dist/` is the engine's; an artifact must not land in it

    asar: true,
    // An addon and its sibling dylibs must be co-located on a real filesystem: a native library
    // cannot be opened from inside the archive, and `@loader_path` finds its siblings beside it.
    // The inference runtime always travels. A speech engine travels when the harness installed
    // one: `sherpa-onnx-node` and the platform package its addon lives in. So does the ONNX
    // runtime turn detection opens, `onnxruntime-node`. Each matches nothing in a project that
    // has none of them.
    asarUnpack: ['**/node_modules/@lloyal-labs/lloyal.node*/**', '**/node_modules/sherpa-onnx-*/**', '**/node_modules/onnxruntime-node/**'],
    // The binaries are prebuilt; there is nothing here to compile.
    npmRebuild: false,
    // Refuse to finish unsigned once signing has been asked for. Without this the packager answers a
    // missing or unusable certificate with a WARNING and produces an unsigned app, and the report
    // would go on to call it signed on the strength of the environment alone — the worst outcome
    // available, since the developer would hand out something they believe Gatekeeper will accept.
    forceCodeSigning: input.sign,

    // `out/` is only the window. The engine is this project's own `bin/run.js`, which imports the
    // compiled cli from `dist/`, and the manifest travels as the application's default for a first
    // launch to copy out. The packager adds the production dependency tree itself.
    files: ['out/**', 'package.json', 'bin/**', 'dist/**', 'harness.yml'],
    // Beside the archive rather than inside it: Eta reads this folder with plain `fs` on every
    // render, resolved from the engine's working directory, which cannot be an archive path.
    extraResources: [{ from: 'src/harness/prompts', to: 'src/harness/prompts' }],

    mac: {
      target: ['dmg'],
      category: 'public.app-category.productivity',
      // Said explicitly, not left to the default. The identity search falls back to a *Mac
      // Developer* certificate — with only a warning — whenever this key is unset, and that is a
      // development certificate: it signs, and no other Mac will accept what it signed.
      type: 'distribution',
      ...(input.icon !== undefined ? { icon: input.icon } : {}),
      // `null` forces an unsigned build; `undefined` lets the packager discover a Developer ID.
      identity: input.sign ? undefined : null,
      hardenedRuntime: input.sign,
      entitlements: input.entitlements,
      entitlementsInherit: input.entitlements,
      gatekeeperAssess: false,
      notarize: input.notarize,
      // The usage string macOS shows on the first microphone request; a bundle without it is refused outright.
      extendInfo: { NSMicrophoneUsageDescription: MICROPHONE_USAGE },
    },

    dmg: {
      contents: [
        { x: 165, y: 205 },
        { x: 495, y: 205, type: 'link', path: '/Applications' },
      ],
    },
  };
}

/** What the notary service is authenticated with, in the shape `@electron/notarize` accepts. */
export type NotaryCredentials =
  | { readonly appleApiKey: string; readonly appleApiKeyId: string; readonly appleApiIssuer: string }
  | { readonly keychainProfile: string; readonly keychain?: string }
  | { readonly appleId: string; readonly appleIdPassword: string; readonly teamId: string };

/**
 * The credentials for one submission, read from the same variables electron-builder reads to
 * notarize the application inside the image.
 *
 * The disk image is submitted separately, by {@link ../commands/ship}, after the packager has
 * finished: the packager notarizes and staples the app, which is what lets it launch, and leaves
 * the image around it unstapled, which is what a browser download is judged on. One route is
 * chosen and only that route's fields are handed over — the library rejects a mixture outright,
 * which is the same rule {@link notaryRoute} exists to enforce.
 *
 * A missing variable is named here rather than passed through empty. The notary service's own
 * answer to an empty issuer is a generic authentication failure, and it arrives at the end of a
 * long build.
 */
export function notaryCredentials(env: NodeJS.ProcessEnv): NotaryCredentials {
  const need = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set, and notarizing needs it.`);
    return value;
  };
  switch (notaryRoute(env)) {
    case 'api-key':
      return { appleApiKey: need('APPLE_API_KEY'), appleApiKeyId: need('APPLE_API_KEY_ID'), appleApiIssuer: need('APPLE_API_ISSUER') };
    // A stored profile keeps the secret in the keychain, where no command line can expose it.
    case 'keychain-profile':
      return { keychainProfile: need('APPLE_KEYCHAIN_PROFILE'), ...(env.APPLE_KEYCHAIN ? { keychain: env.APPLE_KEYCHAIN } : {}) };
    // The password becomes an argument to `notarytool` inside the library, readable by anything
    // running as this user for as long as the submission takes. The packager does the same with it
    // a moment earlier, so this is the environment's exposure rather than this command's, and the
    // way out of it is a key or a stored profile instead.
    default:
      return { appleId: need('APPLE_ID'), appleIdPassword: need('APPLE_APP_SPECIFIC_PASSWORD'), teamId: need('APPLE_TEAM_ID') };
  }
}
