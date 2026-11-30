import {Digest as EffectDigest, SecureRandom} from 'effect/crypto';
import {Base64Url} from 'effect/encoding';
import * as EffectArray from 'effect/Array';
import * as EffectString from 'effect/String';
import * as EffectRecord from 'effect/Record';
import {Cause, Clock, Deferred, Effect, Exit, Fiber, FileSystem, Option, Path, Result, Schema} from 'effect';
import {Digest} from '@threadnote/semantic/contracts';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {
  platformPathFor,
  runtimeCurrentPlatform,
  runtimeNativePlatformTarget,
  runtimePlatform,
} from '@threadnote/platform/system';
import {boundedFileDigest, readBounded, semanticSdkDigest} from '../fingerprint.js';
import {
  LspFault,
  makeLspClient,
  spawnLspWire,
  spawnSemanticProcess,
  type LspWire,
  type WireStop,
} from '../lsp_transport.js';
import {SemanticJavaRuntimeVerifier, SemanticSetupFault, wellFormed} from '../provider.js';
import {makeWindowsJavaStorage, verifyWindowsJavaDirectory} from './java_windows_storage.js';
import {
  JavaPreparationGradle,
  javaGradleOwnedImport,
  consumeJavaPreparationConnection,
  materializeJavaMavenConfiguration,
  verifyJavaPreparationInputs,
  type JavaPreparationInputs,
} from './java_preparation.js';

export const JavaRuntimeCandidate = Schema.Struct({
  serverDirectory: Schema.String,
  serverTreeDigest: Digest,
  runtimeJavaHome: Schema.String,
  runtimeSdkDigest: Digest,
  projectJavaHome: Schema.String,
  projectSdkDigest: Digest,
});
export type JavaRuntimeCandidate = typeof JavaRuntimeCandidate.Type;

/** Retained experimental Darwin pins; no production or all-platform qualification is implied. */
export const javaRuntimeQualification = Object.freeze({
  platform: 'darwin-arm64',
  serverVersion: '1.63.0-202610191322',
  runtimeVersion: '25.0.5+8',
  projectVersion: '21.0.13+9',
  serverTreeDigest: '2157c2e0f504a186de8bbd7d21230442643337d33181aa89e10b870a4f567cd6',
  runtimeSdkDigest: 'e55e2e5a8caf01f0fdd6437d9de55bddaadb7c1d3b5ee3eec96e963a0359bb1a',
  projectSdkDigest: 'dd093e5af74a05c92e4f5102489655696f1ea8cd1c42ac2fb1c27d02083ff604',
  runtimeExecutableDigest: 'd6b5c8ffce485baa7e9aacfd9c652e2999c89053a5070104c598731636bd2249',
  projectExecutableDigest: '0f642542ea1f0be6957557c0db96653ec128113bb5a4aaa7c2534d1d72ddb51f',
  configurationDigest: '0d5587fcd30641a4ce5b59e706d3565a8a7b7b40cd75c1d78ece842722c0b3ee',
} as const);
const JavaPlatformPins = Schema.Struct({
  serverTreeDigest: Digest,
  configurationDigest: Digest,
  configurationDirectory: Schema.Literals([
    'config_mac_arm',
    'config_mac',
    'config_linux',
    'config_linux_arm',
    'config_win',
  ]),
  runtimeSdkDigest: Digest,
  runtimeExecutableDigest: Digest,
  projectSdkDigest: Digest,
  projectExecutableDigest: Digest,
});
const JavaPlatformArtifact = Schema.Struct({
  role: Schema.Literals(['provider', 'runtime-sdk', 'project-sdk']),
  version: Schema.String,
  url: Schema.String,
  archiveSha256: Digest,
  licenseEvidence: Schema.Array(Schema.Struct({url: Schema.String, sha256: Digest})).check(Schema.isMinLength(1)),
});
const JavaPlatformCandidate = Schema.Struct({
  status: Schema.Literal('candidate-artifacts-verified'),
  artifacts: Schema.Array(JavaPlatformArtifact).check(Schema.isBetweenLength(3, 3)),
  runtimePins: JavaPlatformPins,
  productionQualified: Schema.Literal(false),
});
const JavaRuntimePlatform = Schema.Literals([
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-arm64-musl',
  'linux-x64-baseline',
  'linux-x64-baseline-musl',
  'windows-arm64',
  'windows-x64-baseline',
]);
const javaRuntimeProviderArtifact = {
  role: 'provider',
  version: javaRuntimeQualification.serverVersion,
  url: 'https://download.eclipse.org/jdtls/milestones/1.63.0/jdt-language-server-1.63.0-202610191322.tar.gz',
  archiveSha256: 'b1f2abe0b3cccb462cf64fb4a5587c7d09df60cf8be7748b152cbd89d018bdc4',
  licenseEvidence: [
    {
      url: 'https://raw.githubusercontent.com/eclipse-jdtls/eclipse.jdt.ls/d98abba8f04cf041542d9ebb6df0d472a1395606/LICENSE',
      sha256: '209fe24bf55677bbf81c2b0481c1403201fab57b3b4c609971eba4ec8162b99c',
    },
  ],
} as const;
// These source-owned rows are independent of the root qualification evidence ledger.
const javaRuntimePlatformArtifacts: Readonly<Record<string, unknown>> = Object.freeze({
  'darwin-x64': {
    status: 'candidate-artifacts-verified',
    artifacts: [
      javaRuntimeProviderArtifact,
      {
        role: 'runtime-sdk',
        version: javaRuntimeQualification.runtimeVersion,
        url: 'https://github.com/adoptium/temurin25-binaries/releases/download/jdk-25.0.5%2B8/OpenJDK25U-jdk_x64_mac_hotspot_25.0.5_8.tar.gz',
        archiveSha256: '32cd4d2151c91aa00d0fc911edfd05245ed40fa6b1aa894d5f35c928cd67a59d',
        licenseEvidence: [
          {
            url: 'https://raw.githubusercontent.com/openjdk/jdk25u/jdk-25.0.5%2B8/LICENSE',
            sha256: '4b9abebc4338048a7c2dc184e9f800deb349366bdf28eb23c2677a77b4c87726',
          },
        ],
      },
      {
        role: 'project-sdk',
        version: javaRuntimeQualification.projectVersion,
        url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13%2B9/OpenJDK21U-jdk_x64_mac_hotspot_21.0.13_9.tar.gz',
        archiveSha256: '9aa1d1c17ae5467a022679e7e0af5c00797d94ac462ed1a46f4db07a8a34a6dd',
        licenseEvidence: [
          {
            url: 'https://raw.githubusercontent.com/openjdk/jdk21u/jdk-21.0.13%2B9/LICENSE',
            sha256: '4b9abebc4338048a7c2dc184e9f800deb349366bdf28eb23c2677a77b4c87726',
          },
        ],
      },
    ],
    runtimePins: {
      serverTreeDigest: javaRuntimeQualification.serverTreeDigest,
      configurationDirectory: 'config_mac',
      configurationDigest: 'ef14a9c422bf70693155e39063bf34eb57fb712c3445c3346241c513d7615e78',
      runtimeSdkDigest: '173e7fededd0ea3545c3e74b7f4b9ef12a576c59232e38b949b1c9406f80fa56',
      runtimeExecutableDigest: 'faf8f24ae8f76e76c08306ba547bf6e35c3bb100b200d593e2793f7b12ac249f',
      projectSdkDigest: 'e11df572cbe2a2fb01a71191655993f55f1fbc4d960e2a61222832b0349e32c8',
      projectExecutableDigest: 'd8551f4c11e53c003adeb7a8a0c0c203a09c506820953f7cd7409498a584fe42',
    },
    productionQualified: false,
  },
  'linux-arm64': {
    status: 'candidate-artifacts-verified',
    artifacts: [
      javaRuntimeProviderArtifact,
      {
        role: 'runtime-sdk',
        version: javaRuntimeQualification.runtimeVersion,
        url: 'https://github.com/adoptium/temurin25-binaries/releases/download/jdk-25.0.5%2B8/OpenJDK25U-jdk_aarch64_linux_hotspot_25.0.5_8.tar.gz',
        archiveSha256: 'bb5b2ded252f21c6090cf780b0a408ad0d83bbb557e702955643557f13231880',
        licenseEvidence: [
          {
            url: 'https://raw.githubusercontent.com/openjdk/jdk25u/jdk-25.0.5%2B8/LICENSE',
            sha256: '4b9abebc4338048a7c2dc184e9f800deb349366bdf28eb23c2677a77b4c87726',
          },
        ],
      },
      {
        role: 'project-sdk',
        version: javaRuntimeQualification.projectVersion,
        url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13%2B9/OpenJDK21U-jdk_aarch64_linux_hotspot_21.0.13_9.tar.gz',
        archiveSha256: 'e3522e707fc7dbe2a72c30746b1e7068301a0213ecd213d4491f35a14eb55578',
        licenseEvidence: [
          {
            url: 'https://raw.githubusercontent.com/openjdk/jdk21u/jdk-21.0.13%2B9/LICENSE',
            sha256: '4b9abebc4338048a7c2dc184e9f800deb349366bdf28eb23c2677a77b4c87726',
          },
        ],
      },
    ],
    runtimePins: {
      serverTreeDigest: javaRuntimeQualification.serverTreeDigest,
      configurationDirectory: 'config_linux_arm',
      configurationDigest: 'ce14706fe584baa2a5cf219344eda8805eece7927c0df43cd869dcc95d2ccdcc',
      runtimeSdkDigest: '1b52dedddc25fc47ff4acbed73e6b6821b9cdc4aba36cb744b2cd50afa6abef4',
      runtimeExecutableDigest: '9773d145ea1adce8da70e0f9e87ecddad5446f7e5ac05b44a95cecf902b42cb9',
      projectSdkDigest: '79788e55522116897a3b0dce259f24b65a4bed1880265f2befa5fbabefb19a99',
      projectExecutableDigest: '2e4c2fdce6f45af4e637564128a66a03ceeb539971df3ffec791a9588552de67',
    },
    productionQualified: false,
  },
  'linux-arm64-musl': {
    status: 'candidate-artifacts-verified',
    artifacts: [
      javaRuntimeProviderArtifact,
      {
        role: 'runtime-sdk',
        version: javaRuntimeQualification.runtimeVersion,
        url: 'https://github.com/adoptium/temurin25-binaries/releases/download/jdk-25.0.5%2B8/OpenJDK25U-jdk_aarch64_alpine-linux_hotspot_25.0.5_8.tar.gz',
        archiveSha256: 'd02eadc0a0f93faba4be38c8657eb8eef842103a4c7c2400f5827dbd90fc21c9',
        licenseEvidence: [
          {
            url: 'https://raw.githubusercontent.com/openjdk/jdk25u/jdk-25.0.5%2B8/LICENSE',
            sha256: '4b9abebc4338048a7c2dc184e9f800deb349366bdf28eb23c2677a77b4c87726',
          },
        ],
      },
      {
        role: 'project-sdk',
        version: javaRuntimeQualification.projectVersion,
        url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13%2B9/OpenJDK21U-jdk_aarch64_alpine-linux_hotspot_21.0.13_9.tar.gz',
        archiveSha256: 'a41f2d7b886ed318db51543cd045d94dd35179f66df302e6c3fd48a41a6dd9f5',
        licenseEvidence: [
          {
            url: 'https://raw.githubusercontent.com/openjdk/jdk21u/jdk-21.0.13%2B9/LICENSE',
            sha256: '4b9abebc4338048a7c2dc184e9f800deb349366bdf28eb23c2677a77b4c87726',
          },
        ],
      },
    ],
    runtimePins: {
      serverTreeDigest: javaRuntimeQualification.serverTreeDigest,
      configurationDirectory: 'config_linux_arm',
      configurationDigest: 'ce14706fe584baa2a5cf219344eda8805eece7927c0df43cd869dcc95d2ccdcc',
      runtimeSdkDigest: '4f365684f62f2573c594d70f3aacb775d5f55b401be59ad3264c54f516e162c4',
      runtimeExecutableDigest: 'e280c7f9de57b2f56ceeb32d97378031d88cfe624a8d0c09c5e834fd0eab29c0',
      projectSdkDigest: 'cb83c4a98e2a374d164d3f43fe480d1e7f6660210c1b4eabb2eb14c787c7efeb',
      projectExecutableDigest: 'a4b8f76aefa1436141b4be3005440e1af0e98d4062cc071b11b2c7c2fb75340c',
    },
    productionQualified: false,
  },
  'linux-x64-baseline': {
    status: 'candidate-artifacts-verified',
    artifacts: [
      javaRuntimeProviderArtifact,
      {
        role: 'runtime-sdk',
        version: javaRuntimeQualification.runtimeVersion,
        url: 'https://github.com/adoptium/temurin25-binaries/releases/download/jdk-25.0.5%2B8/OpenJDK25U-jdk_x64_linux_hotspot_25.0.5_8.tar.gz',
        archiveSha256: '68982529869257d0ee6b824ec5aa270ff8b118bb438670da0b97ebdab178d7fb',
        licenseEvidence: [
          {
            url: 'https://raw.githubusercontent.com/openjdk/jdk25u/jdk-25.0.5%2B8/LICENSE',
            sha256: '4b9abebc4338048a7c2dc184e9f800deb349366bdf28eb23c2677a77b4c87726',
          },
        ],
      },
      {
        role: 'project-sdk',
        version: javaRuntimeQualification.projectVersion,
        url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13%2B9/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13_9.tar.gz',
        archiveSha256: 'd7f5d5cf865a2902b70ff549b97586a7d3f234e016f041ab447ea740c7d66d1c',
        licenseEvidence: [
          {
            url: 'https://raw.githubusercontent.com/openjdk/jdk21u/jdk-21.0.13%2B9/LICENSE',
            sha256: '4b9abebc4338048a7c2dc184e9f800deb349366bdf28eb23c2677a77b4c87726',
          },
        ],
      },
    ],
    runtimePins: {
      serverTreeDigest: javaRuntimeQualification.serverTreeDigest,
      configurationDirectory: 'config_linux',
      configurationDigest: 'c61a9d01b358ed6b38ce9cbc35cee1f8d83188bb87d783d722712b03c4b602d6',
      runtimeSdkDigest: 'ed811c0a049c2fb3d81a2768842717132b318ac7300652f7a90fd056005e92f6',
      runtimeExecutableDigest: '1bf1aaef01e4f8d7c85d913c60fb2ee4624cbe54d4053254c59657b7ea913b25',
      projectSdkDigest: '26e03b00620cb93a938960f9f7c54d31208faca2b922c3ac9593ae6ea5d15663',
      projectExecutableDigest: '9cad3f2620d3ef2ed10b26f922af7e773d54fdaa05f615d6d6df014f3fec4155',
    },
    productionQualified: false,
  },
  'linux-x64-baseline-musl': {
    status: 'candidate-artifacts-verified',
    artifacts: [
      javaRuntimeProviderArtifact,
      {
        role: 'runtime-sdk',
        version: javaRuntimeQualification.runtimeVersion,
        url: 'https://github.com/adoptium/temurin25-binaries/releases/download/jdk-25.0.5%2B8/OpenJDK25U-jdk_x64_alpine-linux_hotspot_25.0.5_8.tar.gz',
        archiveSha256: 'efc86581260b73c340c313e7577c4c85d6a8a899edc3748d78bee5238fe44a4e',
        licenseEvidence: [
          {
            url: 'https://raw.githubusercontent.com/openjdk/jdk25u/jdk-25.0.5%2B8/LICENSE',
            sha256: '4b9abebc4338048a7c2dc184e9f800deb349366bdf28eb23c2677a77b4c87726',
          },
        ],
      },
      {
        role: 'project-sdk',
        version: javaRuntimeQualification.projectVersion,
        url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13%2B9/OpenJDK21U-jdk_x64_alpine-linux_hotspot_21.0.13_9.tar.gz',
        archiveSha256: 'dc453842ee3f24710258f42a95bdfe5c2bfc0ca9d70c12f950ead82aee0c8361',
        licenseEvidence: [
          {
            url: 'https://raw.githubusercontent.com/openjdk/jdk21u/jdk-21.0.13%2B9/LICENSE',
            sha256: '4b9abebc4338048a7c2dc184e9f800deb349366bdf28eb23c2677a77b4c87726',
          },
        ],
      },
    ],
    runtimePins: {
      serverTreeDigest: javaRuntimeQualification.serverTreeDigest,
      configurationDirectory: 'config_linux',
      configurationDigest: 'c61a9d01b358ed6b38ce9cbc35cee1f8d83188bb87d783d722712b03c4b602d6',
      runtimeSdkDigest: '5b9ccc2a820910268a35e1590b257c77c038df60e91790c1bd7ce480338dc1e3',
      runtimeExecutableDigest: '9ec25ec8e3e7b30a8deaffbff7ff875d1ebbca3cf188e4fd83e475f047fa1875',
      projectSdkDigest: '31873358f59c5bfe6b7a7fd63e87bd204df22d3d012969bfc889724268760885',
      projectExecutableDigest: '3ebc452dae73c83e495b1cccd84317fbfe6bdb320752ecbaeb04fef4c7023d7d',
    },
    productionQualified: false,
  },
  'windows-x64-baseline': {
    status: 'candidate-artifacts-verified',
    artifacts: [
      javaRuntimeProviderArtifact,
      {
        role: 'runtime-sdk',
        version: '25.0.5.1+2',
        url: 'https://download.visualstudio.microsoft.com/download/pr/b06e42d9-c16f-439b-b399-bd37144ef051/cea72822a5cf5535da447377d52f9da7/microsoft-jdk-25.0.5.1-windows-x64.zip',
        archiveSha256: '0c5f4cbd780990d48727d7b65a7be042936548938b286587748f1c71415cf8ee',
        licenseEvidence: [
          {
            url: 'https://raw.githubusercontent.com/microsoft/openjdk-jdk25u/release/jdk-25.0.5.1_2/LICENSE',
            sha256: '4b9abebc4338048a7c2dc184e9f800deb349366bdf28eb23c2677a77b4c87726',
          },
        ],
      },
      {
        role: 'project-sdk',
        version: '21.0.13.1+2',
        url: 'https://download.visualstudio.microsoft.com/download/pr/8655481c-e073-4a0f-9299-24a100f77097/b06c72832c1cb5c16bd85a1fba2c309d/microsoft-jdk-21.0.13.1-windows-x64.zip',
        archiveSha256: '206e1fff36e6651cf3317901f185b66e755b4a4cbac916260b3595444deb5452',
        licenseEvidence: [
          {
            url: 'https://raw.githubusercontent.com/microsoft/openjdk-jdk21u/release/jdk-21.0.13.1_2/LICENSE',
            sha256: '4b9abebc4338048a7c2dc184e9f800deb349366bdf28eb23c2677a77b4c87726',
          },
        ],
      },
    ],
    runtimePins: {
      serverTreeDigest: javaRuntimeQualification.serverTreeDigest,
      configurationDirectory: 'config_win',
      configurationDigest: 'e196936a778103c6c5ffecf130f83ee964bfd33580c39ea5270d223e4ea69ac2',
      runtimeSdkDigest: '517ca00cdd2da1e4179e5de0e92ff483f5f2e4beae46a055e7fea838d47597e0',
      runtimeExecutableDigest: '05401753383b91f21af9b766d894b245e28dde7211eee91ae570fbc5de26677a',
      projectSdkDigest: '1ba22bebdf2003eb7d972f338293120f17568516d776996ee14824e4eb0a1056',
      projectExecutableDigest: '0a3e449ccda6d2608b8adecc37bf3252a5791a6588c28897bf60fc3aa94b5410',
    },
    productionQualified: false,
  },
  'windows-arm64': {
    status: 'candidate-artifacts-verified',
    artifacts: [
      javaRuntimeProviderArtifact,
      {
        role: 'runtime-sdk',
        version: '25.0.5.1+2',
        url: 'https://download.visualstudio.microsoft.com/download/pr/b06e42d9-c16f-439b-b399-bd37144ef051/26dca4ea7402509840edf0f7b4233963/microsoft-jdk-25.0.5.1-windows-aarch64.zip',
        archiveSha256: '7d1489ade6ba540211efe5a288c73e8315584d5023da1d2a341428ad15640c9c',
        licenseEvidence: [
          {
            url: 'https://raw.githubusercontent.com/microsoft/openjdk-jdk25u/release/jdk-25.0.5.1_2/LICENSE',
            sha256: '4b9abebc4338048a7c2dc184e9f800deb349366bdf28eb23c2677a77b4c87726',
          },
        ],
      },
      {
        role: 'project-sdk',
        version: '21.0.13.1+2',
        url: 'https://download.visualstudio.microsoft.com/download/pr/8655481c-e073-4a0f-9299-24a100f77097/623bab66c9ef9833fc352762ae9e09cf/microsoft-jdk-21.0.13.1-windows-aarch64.zip',
        archiveSha256: '3545c14d3706dbea3165e8ab9bcc157f62ebed0da917b984cc02f577597ec991',
        licenseEvidence: [
          {
            url: 'https://raw.githubusercontent.com/microsoft/openjdk-jdk21u/release/jdk-21.0.13.1_2/LICENSE',
            sha256: '4b9abebc4338048a7c2dc184e9f800deb349366bdf28eb23c2677a77b4c87726',
          },
        ],
      },
    ],
    runtimePins: {
      serverTreeDigest: javaRuntimeQualification.serverTreeDigest,
      configurationDirectory: 'config_win',
      configurationDigest: 'e196936a778103c6c5ffecf130f83ee964bfd33580c39ea5270d223e4ea69ac2',
      runtimeSdkDigest: '310e1545766e70735569212b0ac8566acc83dcda2877ff5318dcc2e3c1d4b86b',
      runtimeExecutableDigest: '210675a848722c5b5bedf1f677e3a4c3d8c3dfdddddbc4d276d8d64273a772ec',
      projectSdkDigest: '310fd01f54ec38f2066c87c947de366b6b0ac8177787c316d57267d501eb5549',
      projectExecutableDigest: '6b0425c3a3376133d2d1740cb0b6208853031aecd99311c4a586dacc32a09b36',
    },
    productionQualified: false,
  },
});
/** Decode one reviewed source pin image without granting any process or writer capability. */
export function selectJavaRuntimePlatformPins(platform: string | undefined, candidate: unknown) {
  if (!Schema.is(JavaRuntimePlatform)(platform)) return undefined;
  try {
    const row = Schema.decodeUnknownSync(JavaPlatformCandidate)(candidate);
    const roles = new Set(EffectArray.map(row.artifacts, artifact => artifact.role));
    const provider = EffectArray.findFirst(row.artifacts, artifact => artifact.role === 'provider');
    const runtime = EffectArray.findFirst(row.artifacts, artifact => artifact.role === 'runtime-sdk');
    const project = EffectArray.findFirst(row.artifacts, artifact => artifact.role === 'project-sdk');
    if (
      roles.size !== 3 ||
      Option.isNone(provider) ||
      Option.isNone(runtime) ||
      Option.isNone(project) ||
      provider.value.version !== javaRuntimeQualification.serverVersion ||
      !EffectString.startsWith('25.')(runtime.value.version) ||
      !EffectString.startsWith('21.')(project.value.version)
    )
      return undefined;
    const config = EffectString.startsWith('darwin-')(platform)
      ? EffectString.endsWith('arm64')(platform)
        ? 'config_mac_arm'
        : 'config_mac'
      : EffectString.startsWith('windows-')(platform)
        ? 'config_win'
        : EffectString.startsWith('linux-arm64')(platform)
          ? 'config_linux_arm'
          : 'config_linux';
    if (row.runtimePins.configurationDirectory !== config) return undefined;
    return {
      ...javaRuntimeQualification,
      ...row.runtimePins,
      platform,
      runtimeVersion: runtime.value.version,
      projectVersion: project.value.version,
    };
  } catch {
    return undefined;
  }
}
/** Select execution pins only from immutable product source, never a host profile or evidence ledger. */
export function javaRuntimePinsForHost() {
  const platform = runtimeNativePlatformTarget();
  if (platform === javaRuntimeQualification.platform)
    return {...javaRuntimeQualification, configurationDirectory: 'config_mac_arm' as const};
  return selectJavaRuntimePlatformPins(platform, platform ? javaRuntimePlatformArtifacts[platform] : undefined);
}
export const isCurrentJavaRuntimePlatform = (platform: string) =>
  Schema.is(JavaRuntimePlatform)(platform) && runtimeNativePlatformTarget() === platform;
export const javaExecutable = (home: string) =>
  platformPathFor(runtimePlatform).join(home, 'bin', runtimePlatform === 'win32' ? 'java.exe' : 'java');
const javaRuntimeSetupAction = (versions = javaRuntimePinsForHost() ?? javaRuntimeQualification) =>
  `Configure the host-approved JDT LS ${javaRuntimeQualification.serverVersion}, server Java ${versions.runtimeVersion} and separate project Java ${versions.projectVersion} SDKs with their qualified full-tree digests; platform-specific archive, license, complete-tree and executable pins are required for this experimental profile`;
export function javaRuntimeRequirementsForHost() {
  const pins = javaRuntimePinsForHost();
  const versions = pins ?? javaRuntimeQualification;
  return {
    platform: pins?.platform ?? 'unavailable',
    runtimeSdk: {language: 'java' as const, version: versions.runtimeVersion},
    projectSdk: {language: 'java' as const, version: versions.projectVersion},
    nextAction: javaRuntimeSetupAction(versions),
  };
}
const fail = () => LspFault.make({code: 'prerequisite'});
const setupFault = (component: 'provider' | 'runtime' | 'project', reason: SemanticSetupFault['reason']) => {
  const versions = javaRuntimePinsForHost() ?? javaRuntimeQualification;
  return SemanticSetupFault.make({
    providerId: 'jdtls',
    component: component === 'provider' ? 'provider' : 'sdk',
    reason,
    requiredVersion: javaRuntimeQualification.serverVersion,
    requiredSdkVersion: component === 'project' ? versions.projectVersion : versions.runtimeVersion,
    nextAction: javaRuntimeSetupAction(versions),
  });
};
export const provisionJavaAnalysisDirectory = Effect.fn('semantic.provisionJavaAnalysisDirectory')(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = path.dirname(directory);
  if ((yield* fs.realPath(parent)) !== parent || (yield* fs.stat(parent)).type !== 'Directory') return yield* fail();
  if (runtimeCurrentPlatform() === 'win32') return yield* verifyWindowsJavaDirectory(directory, true);
  if (!(yield* fs.exists(directory))) yield* fs.makeDirectory(directory, {mode: 0o700});
  if ((yield* fs.realPath(directory)) !== directory || (yield* fs.stat(directory)).mode & 0o077) return yield* fail();
});
const inside = (root: string, file: string, separator: string) =>
  root === file || EffectString.startsWith(root + separator)(file);

/** One cleanup owner for a Java project/copy and its runtime. An unconfirmed process keeps the entire tree. */
export const makeJavaWorkspace = Effect.fn('semantic.makeJavaWorkspace')(function* (
  parent: string,
  windowsAnalysis = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!path.isAbsolute(parent) || path.resolve(parent) !== parent || (yield* fs.realPath(parent)) !== parent)
    return yield* fail();
  if (runtimePlatform === 'win32' && !windowsAnalysis) return yield* fail();
  let state: 'unused' | 'held' | 'drained' | 'closing' | 'disposed' | 'unknown' = 'unused';
  let invalid = false;
  const windowsStorage =
    runtimePlatform === 'win32'
      ? yield* makeWindowsJavaStorage(parent, () => state === 'unused' && !invalid)
      : undefined;
  if (!windowsStorage) {
    const parentInfo = yield* fs.stat(parent);
    if (parentInfo.type !== 'Directory' || parentInfo.mode & 0o077) return yield* fail();
  }
  const directory = windowsStorage?.directory ?? (yield* fs.makeTempDirectory({directory: parent, prefix: 'java-'}));
  const original = windowsStorage ? undefined : yield* fs.stat(directory);
  const inputs: {file: string; digest: string; identity: FileSystem.File.Info}[] = [];
  const verifyInput = Effect.fn('semantic.verifyJavaDisposableInput')(function* (input: (typeof inputs)[number]) {
    const current = yield* fs.lstat(input.file);
    const same = (value: FileSystem.File.Info) =>
      value.type === 'File' &&
      value.dev === input.identity.dev &&
      Option.isSome(value.ino) &&
      Option.isSome(input.identity.ino) &&
      value.ino.value === input.identity.ino.value &&
      value.mode === input.identity.mode &&
      value.size === input.identity.size;
    if (
      !same(current) ||
      (yield* fs.realPath(input.file)) !== input.file ||
      sha256HexSync(yield* readBounded(input.file, 64 * 1024 * 1024)) !== input.digest ||
      !same(yield* fs.lstat(input.file))
    )
      return yield* fail();
  });
  const verifyDirectory = Effect.gen(function* () {
    if (invalid) return yield* fail();
    if (windowsStorage) return yield* windowsStorage.verify;
    if (!original) return yield* fail();
    const current = yield* fs.stat(directory);
    if (
      (yield* fs.realPath(directory)) !== directory ||
      current.type !== 'Directory' ||
      current.mode & 0o077 ||
      Option.isNone(original.ino) ||
      Option.isNone(current.ino) ||
      original.dev !== current.dev ||
      original.ino.value !== current.ino.value
    )
      return yield* fail();
  }).pipe(
    Effect.onError(() =>
      Effect.sync(() => {
        invalid = true;
      }),
    ),
  );
  const verifyLive = verifyDirectory.pipe(
    Effect.andThen(
      Effect.gen(function* () {
        for (const input of inputs) yield* verifyInput(input);
      }),
    ),
    Effect.onError(() =>
      Effect.sync(() => {
        invalid = true;
      }),
    ),
  );
  const verify = Effect.suspend(() =>
    state === 'closing' || state === 'disposed' || state === 'unknown' ? fail() : verifyLive,
  );
  yield* verify;
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      const retained = state === 'held' || invalid;
      state = 'closing';
      if (retained) {
        state = 'unknown';
        // The original Job may still open native model, projection, config and bundle names.
        return Effect.void;
      }
      return verifyLive.pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (windowsStorage) yield* windowsStorage.close;
            else yield* fs.remove(directory, {recursive: true});
          }),
        ),
        Effect.andThen(
          Effect.sync(() => {
            state = 'disposed';
          }),
        ),
        Effect.onError(() =>
          Effect.sync(() => {
            state = 'unknown';
          }),
        ),
      );
    }).pipe(Effect.orDie),
  );
  return {
    directory,
    ...(windowsStorage ? {windowsStorage} : {}),
    verify,
    /** Only this owner's successful removal can establish disposal; absence is never a receipt. */
    verifyDisposed: Effect.suspend(() => (state === 'disposed' && !invalid ? Effect.void : fail())),
    retainInput: (file: string, digest: string) =>
      Effect.suspend(() =>
        state !== 'held'
          ? fail()
          : Effect.gen(function* () {
              yield* verifyDirectory;
              if (
                state !== 'held' ||
                !Schema.is(Digest)(digest) ||
                !path.isAbsolute(file) ||
                path.resolve(file) !== file ||
                file === directory ||
                !inside(directory, file, path.sep) ||
                inputs.length >= 512 ||
                EffectArray.some(inputs, input => input.file === file)
              )
                return yield* fail();
              const identity = yield* fs.lstat(file);
              if (identity.mode & 0o077) return yield* fail();
              const input = {file, digest, identity};
              yield* verifyInput(input);
              if (
                state !== 'held' ||
                invalid ||
                inputs.length >= 512 ||
                EffectArray.some(inputs, input => input.file === file)
              )
                return yield* fail();
              inputs.push(input);
            }).pipe(
              Effect.onError(() =>
                Effect.sync(() => {
                  invalid = true;
                }),
              ),
            ),
      ),
    hold: verify.pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (state !== 'unused') return fail();
          state = 'held';
          return Effect.void;
        }),
      ),
    ),
    confirmDrained: (receipt: {readonly drained: boolean; readonly stdioClosed: boolean}) =>
      verify.pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (state !== 'held' || !receipt.drained || !receipt.stdioClosed) return LspFault.make({code: 'exit'});
            state = 'drained';
            return Effect.void;
          }),
        ),
      ),
  };
});
export type JavaWorkspace = Effect.Success<ReturnType<typeof makeJavaWorkspace>>;

export type JavaPreparationOwnerPlan = 'provider-tree' | 'provider-and-gradle-foreground';
export const javaPreparationOwnerContract = 'original-preparation-owners-v1' as const;
type JavaPreparationOwnerRole = 'provider' | 'gradle-foreground';

/** Private host composition only. A role or a PID is never a process capability or a reuse proof. */
export const makeJavaPreparationOwners = Effect.fn('semantic.makeJavaPreparationOwners')(function* (
  plan: JavaPreparationOwnerPlan,
) {
  if (plan !== 'provider-tree' && plan !== 'provider-and-gradle-foreground') return yield* fail();
  const roles: readonly JavaPreparationOwnerRole[] =
    plan === 'provider-tree' ? ['provider'] : ['provider', 'gradle-foreground'];
  const attempted = new Set<JavaPreparationOwnerRole>();
  const captured = new Map<JavaPreparationOwnerRole, Effect.Effect<WireStop, unknown>>();
  let unknown = false;
  let closing = false;
  const refuse = (): never => {
    unknown = true;
    throw fail();
  };
  const beforeLaunch = (role: JavaPreparationOwnerRole): void => {
    if (closing || unknown || !roles.includes(role) || attempted.has(role)) refuse();
    attempted.add(role);
  };
  const capture = (role: JavaPreparationOwnerRole, originalFinish: Effect.Effect<WireStop, unknown>): void => {
    if (closing || !attempted.has(role) || captured.has(role) || !Effect.isEffect(originalFinish)) refuse();
    // Even after another owner becomes uncertain, retain this original capability for cleanup.
    captured.set(role, originalFinish);
  };
  const verify = Effect.suspend(() => {
    if (closing || unknown || EffectArray.some(roles, role => !captured.has(role))) {
      unknown = true;
      return fail();
    }
    return Effect.void;
  });
  const finish = yield* Effect.cached(
    Effect.uninterruptible(
      Effect.gen(function* () {
        closing = true;
        for (const role of attempted) if (!captured.has(role)) unknown = true;
        // Start every captured owner even when another fails. One shared deadline bounds the
        // collection; the original native finishes keep their own finite cleanup contracts.
        const finishing = yield* Effect.all(
          EffectArray.flatMap(roles, role => {
            const original = captured.get(role);
            return original ? [Effect.exit(original)] : [];
          }),
          {concurrency: 2},
        ).pipe(Effect.timeoutOption(30000), Effect.interruptible, Effect.forkChild);
        const completed = yield* Fiber.await(finishing);
        if (Exit.isFailure(completed) || Option.isNone(completed.value)) unknown = true;
        else
          for (const receipt of completed.value.value)
            if (Exit.isFailure(receipt) || !receipt.value.drained || !receipt.value.stdioClosed) unknown = true;
        return Object.freeze({drained: !unknown, stdioClosed: !unknown});
      }),
    ),
  );
  return Object.freeze({
    beforeLaunch,
    capture,
    verify,
    markUnknown: () => {
      unknown = true;
    },
    finish,
  });
});

/** Nearest importer ancestor, outside the unchanged source copy. This is bootstrap selection, not a sandbox. */
export const makeJavaMavenBoundary = Effect.fn('semantic.makeJavaMavenBoundary')(function* (workspace: JavaWorkspace) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* workspace.verify;
  const directory = path.join(workspace.directory, '.mvn');
  yield* fs.makeDirectory(directory, {mode: 0o700});
  const original = yield* fs.stat(directory);
  let invalid = false;
  const verify = Effect.suspend(() => (invalid ? fail() : workspace.verify)).pipe(
    Effect.andThen(
      Effect.gen(function* () {
        const current = yield* fs.stat(directory);
        if (
          (yield* fs.realPath(directory)) !== directory ||
          current.type !== 'Directory' ||
          current.mode & 0o077 ||
          Option.isNone(original.ino) ||
          Option.isNone(current.ino) ||
          original.dev !== current.dev ||
          original.ino.value !== current.ino.value ||
          (yield* fs.readDirectory(directory)).length !== 0
        )
          return yield* fail();
      }),
    ),
    Effect.onError(() =>
      Effect.sync(() => {
        invalid = true;
      }),
    ),
  );
  yield* verify;
  return {directory, verify};
});

/** One fixed context for the original foreground and the actual Buildship Tooling API requests. */
export const javaGradleJvmArguments = (temporary: string) => [
  '-Xms64m',
  '-Xmx256m',
  '-Dfile.encoding=UTF-8',
  '-Duser.country=',
  '-Duser.language=en',
  '-Duser.variant=',
  '-Djava.io.tmpdir=' + temporary,
];
export function javaGradleBootstrapProperties(javaHome: string, temporary: string) {
  // Gradle ArgumentsSplitter treats quotes as delimiters, not backslash escapes.
  // Close/reopen double quotes around a single-quoted literal double quote.
  const quote = (value: string) => '"' + EffectString.replaceAll('"', `"'"'"`)(value) + '"';
  // java.util.Properties consumes backslashes and ISO-8859-1; encode UTF16 units explicitly.
  const property = (value: string) =>
    EffectArray.join(
      EffectArray.map(EffectString.split(value, ''), unit => {
        const code = Option.getOrThrow(EffectString.charCodeAt(0)(unit));
        return unit === '\\'
          ? '\\\\'
          : code < 32 || code > 126
            ? '\\u' + EffectString.padStart(4, '0')(code.toString(16))
            : unit;
      }),
      '',
    );
  return (
    'org.gradle.java.installations.auto-detect=false\norg.gradle.java.installations.auto-download=false\norg.gradle.java.installations.paths=' +
    property(javaHome) +
    // Buildship probes BuildEnvironment before applying the operation's setJavaHome.
    // Pin that bootstrap too; JDT's launcher JVM is intentionally a different SDK.
    '\norg.gradle.java.home=' +
    property(javaHome) +
    '\norg.gradle.jvmargs=' +
    property(EffectArray.join(EffectArray.map(javaGradleJvmArguments(temporary), quote), ' ')) +
    '\norg.gradle.caching=false\norg.gradle.configuration-cache=false\n'
  );
}

/** Raw Gradle readiness is data from the captured original stdout, never an ownership token. */
export function makeJavaGradleFrameDecoder(onReady: (frame: string) => void) {
  const decoder = new TextDecoder('utf-8', {fatal: true});
  let line = '',
    logDiscarded = false;
  const ready = () => EffectString.startsWith('THREADNOTE_OWNED_READY_V1 ')(line);
  const accept = (text: string) => {
    const parts = EffectString.split(text, '\n');
    for (let i = 0; i < parts.length; i++) {
      if (!logDiscarded) {
        line += parts[i];
        if (ready() && line.length > 12288) throw LspFault.make({code: 'capacity'});
        if (!ready() && line.length > 4096) {
          line = '';
          logDiscarded = true;
        }
      }
      if (i < parts.length - 1) {
        if (!logDiscarded && ready()) onReady(EffectString.replace(/\r$/u, '')(line));
        line = '';
        logDiscarded = false;
      }
    }
  };
  return {
    push: (bytes: Uint8Array) => accept(decoder.decode(bytes, {stream: true})),
    finish: () => {
      accept(decoder.decode());
      if (!logDiscarded && ready()) throw LspFault.make({code: 'protocol'});
    },
  };
}
export function decodeJavaGradleReady(
  frame: string,
  expected: {
    readonly nonce: string;
    readonly javaHome: string;
    readonly baseDirectory: string;
    readonly temporary: string;
    readonly pid: number;
  },
) {
  const denied = () => {
    throw LspFault.make({code: 'prerequisite'});
  };
  const fields = EffectString.split(frame, ' ');
  if (
    frame.length > 12288 ||
    fields.length !== 5 ||
    fields[0] !== 'THREADNOTE_OWNED_READY_V1' ||
    fields[1] !== expected.nonce ||
    !/^[a-f0-9-]{36}$/u.test(fields[2]) ||
    !/^[a-f0-9]{64}$/u.test(fields[3])
  )
    return denied();
  const bytes = Result.match(Base64Url.decode(fields[4]), {onFailure: denied, onSuccess: value => value});
  let image: string;
  try {
    image = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  } catch {
    return denied();
  }
  if (Base64Url.encode(bytes) !== fields[4] || image.length > 8192 || sha256HexSync(image) !== fields[3])
    return denied();
  const values: string[] = [];
  let at = 0;
  while (at < image.length) {
    const separator = EffectString.indexOf(':')(EffectString.slice(at)(image));
    const split = Option.isSome(separator) ? at + separator.value : -1,
      size = Number(EffectString.slice(at, split)(image));
    if (
      split <= at ||
      !/^\d+$/u.test(EffectString.slice(at, split)(image)) ||
      !Number.isSafeInteger(size) ||
      size > 4096 ||
      split + 1 + size > image.length
    )
      return denied();
    values.push(EffectString.slice(split + 1, split + 1 + size)(image));
    at = split + 1 + size;
  }
  const options = EffectArray.map(javaGradleJvmArguments(expected.temporary), value =>
    value === '-Duser.country=' || value === '-Duser.variant=' ? EffectString.slice(0, -1)(value) : value,
  ).sort();
  if (
    values.length !== 10 + options.length ||
    values[0] !== fields[2] ||
    values[1] !== expected.javaHome ||
    values[2] !== '21' ||
    values[3] !== 'Eclipse Adoptium' ||
    values[4] !== expected.baseDirectory ||
    values[5] !== String(expected.pid) ||
    values[6] !== '10800000' ||
    values[7] !== 'NORMAL' ||
    values[8] !== 'true' ||
    values[9] !== 'ENABLED' ||
    JSON.stringify(values.slice(10)) !== JSON.stringify(options)
  )
    return denied();
  return Object.freeze({uid: fields[2], contextHash: fields[3]});
}
export const verifyJavaGradleInstallation = Effect.fn('semantic.verifyJavaGradleInstallation')(function* (
  configuration: typeof JavaPreparationGradle.Type,
) {
  const fs = yield* FileSystem.FileSystem,
    path = yield* Path.Path;
  yield* Schema.decodeEffect(JavaPreparationGradle, {onExcessProperty: 'error'})(configuration);
  const directory = configuration.sdkDirectory;
  if (
    !path.isAbsolute(directory) ||
    path.resolve(directory) !== directory ||
    (yield* fs.realPath(directory)) !== directory ||
    (yield* fs.stat(directory)).type !== 'Directory' ||
    (yield* semanticSdkDigest(directory)) !== javaGradleOwnedImport.sdkDigest
  )
    return yield* fail();
  const bytes = yield* readBounded(path.join(directory, 'THREADNOTE-SOURCE-OVERLAY.json'), 128 * 1024);
  const parsed = yield* Effect.try({
    try: () => JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)),
    catch: () => LspFault.make({code: 'prerequisite'}),
  });
  yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      kind: Schema.Literal('source-overlay-derivative'),
      official: Schema.Literal(false),
      fullSourceBuild: Schema.Literal(false),
      patchSha256: Schema.Literal(javaGradleOwnedImport.patchSha256),
      recipeSha256: Schema.Literal(javaGradleOwnedImport.recipeSha256),
      pins: Schema.Struct({
        providerCommit: Schema.Literal(javaGradleOwnedImport.providerCommit),
        consumerCommit: Schema.Literal(javaGradleOwnedImport.consumerCommit),
      }),
    }),
  )(parsed).pipe(Effect.mapError(() => LspFault.make({code: 'prerequisite'})));
});
/** Actual completed provider operations; a ready frame or a BuildEnvironment shortcut cannot satisfy this join. */
export function verifyJavaGradleOperationFrames(
  events: ReadonlyMap<string, string>,
  expected: {readonly attempt: string; readonly launch: string; readonly uid: string; readonly contextHash: string},
  complete: boolean,
) {
  if (events.size > 256) throw LspFault.make({code: 'capacity'});
  const operations = new Map<string, Set<string>>();
  for (const [name, frame] of events) {
    const values = EffectString.split(EffectString.trimEnd(frame), ' ');
    if (
      !EffectString.endsWith('\n')(frame) ||
      frame.length > 1024 ||
      values.length !== 7 ||
      values[0] !== 'THREADNOTE_OWNED_OPERATION_V1' ||
      values[1] !== expected.attempt ||
      values[2] !== expected.launch ||
      values[4] !== expected.uid ||
      values[5] !== expected.contextHash ||
      !/^[a-f0-9-]{36}$/u.test(values[3]) ||
      !['connected', 'success'].includes(values[6]) ||
      name !== values[3] + '.' + values[6]
    )
      throw LspFault.make({code: 'protocol'});
    const statuses = operations.get(values[3]) ?? new Set<string>();
    if (statuses.has(values[6])) throw LspFault.make({code: 'protocol'});
    statuses.add(values[6]);
    operations.set(values[3], statuses);
  }
  if (
    complete &&
    (operations.size === 0 ||
      EffectArray.some(
        [...operations.values()],
        states => !states.has('connected') || !states.has('success') || states.size !== 2,
      ))
  )
    throw LspFault.make({code: 'protocol'});
  return operations.size;
}
export const makeJavaGradleForeground = Effect.fn('semantic.makeJavaGradleForeground')(function* (options: {
  readonly configuration: typeof JavaPreparationGradle.Type;
  readonly workspace: JavaWorkspace;
  readonly project: string;
  readonly runtimeDirectory: string;
  readonly javaHome: string;
  readonly verify: Effect.Effect<void, unknown>;
  readonly beforeLaunch: () => void;
  readonly capture: (finish: Effect.Effect<WireStop>) => void;
}) {
  const fs = yield* FileSystem.FileSystem,
    path = yield* Path.Path,
    random = yield* SecureRandom.SecureRandom,
    digest = yield* EffectDigest.Digest;
  yield* options.verify;
  yield* verifyJavaGradleInstallation(options.configuration);
  const root = options.runtimeDirectory,
    userHome = path.join(root, 'gradle'),
    temporary = path.join(root, 'tmp'),
    baseDirectory = path.join(userHome, 'daemon');
  const nonce = sha256HexSync((yield* random.uuidV4()) + (yield* random.uuidV4())),
    attempt = sha256HexSync((yield* random.uuidV4()) + (yield* random.uuidV4()));
  const events = path.join(root, 'gradle-owned-events'),
    controlFile = path.join(root, 'gradle-owned-control');
  yield* fs.makeDirectory(events, {mode: 0o700});
  const eventIdentity = yield* fs.stat(events);
  const propertiesFile = path.join(userHome, 'gradle.properties');
  const properties = javaGradleBootstrapProperties(options.javaHome, temporary);
  yield* fs.writeFileString(propertiesFile, properties, {mode: 0o600, flag: 'wx'});
  yield* options.workspace.retainInput(propertiesFile, sha256HexSync(properties));
  const ready = yield* Deferred.make<string, LspFault>();
  let seenReady = false,
    stderr = '';
  const decoder = makeJavaGradleFrameDecoder(frame => {
    if (seenReady) throw LspFault.make({code: 'protocol'});
    seenReady = true;
    Deferred.doneUnsafe(ready, Effect.succeed(frame));
  });
  const ownedProcess = yield* spawnSemanticProcess(
    {
      command: javaExecutable(options.javaHome),
      cwd: options.project,
      beforeCreation: options.beforeLaunch,
      captureOriginal: (_pid, finish) => options.capture(finish),
      args: [
        ...javaGradleJvmArguments(temporary),
        '-Duser.home=' + path.join(root, 'home'),
        '-Dthreadnote.ownedImport.launchNonce=' + nonce,
        '-javaagent:' +
          path.join(options.configuration.sdkDirectory, 'lib/agents/gradle-instrumentation-agent-9.8.2.jar'),
        '-jar',
        path.join(options.configuration.sdkDirectory, 'lib/gradle-gradle-cli-main-9.8.2.jar'),
        '--foreground',
        '--gradle-user-home',
        userHome,
        '--offline',
      ],
      environment: {
        PATH: path.join(options.javaHome, 'bin') + (runtimePlatform === 'win32' ? '' : ':/usr/bin:/bin'),
        JAVA_HOME: options.javaHome,
        HOME: path.join(root, 'home'),
        TMPDIR: temporary,
        ...(runtimePlatform === 'win32' ? {TEMP: temporary, TMP: temporary, USERPROFILE: path.join(root, 'home')} : {}),
        GRADLE_USER_HOME: userHome,
        JAVA_TOOL_OPTIONS: '',
        _JAVA_OPTIONS: '',
        JDK_JAVA_OPTIONS: '',
        CLASSPATH: '',
      },
    },
    {
      stdout: decoder.push,
      stderr: bytes => {
        stderr = EffectString.slice(-4096)(stderr + new TextDecoder().decode(bytes));
        if (EffectString.includes('panicked at')(stderr)) throw LspFault.make({code: 'exit'});
      },
      end: stdout => {
        if (stdout) decoder.finish();
      },
      failed: fault => {
        Deferred.doneUnsafe(ready, Effect.fail(fault));
      },
    },
  );
  const frame = yield* Deferred.await(ready).pipe(
    Effect.timeoutOption(30000),
    Effect.flatMap(result => (Option.isSome(result) ? Effect.succeed(result.value) : LspFault.make({code: 'timeout'}))),
  );
  const identity = yield* Effect.try({
    try: () =>
      decodeJavaGradleReady(frame, {
        nonce,
        javaHome: options.javaHome,
        baseDirectory,
        temporary,
        pid: ownedProcess.pid,
      }),
    catch: () => LspFault.make({code: 'prerequisite'}),
  });
  const values = {
    version: '1',
    attemptNonce: attempt,
    launchNonce: nonce,
    uid: identity.uid,
    contextHash: identity.contextHash,
    project: options.project,
    userHome,
    baseDir: baseDirectory,
    javaHome: options.javaHome,
    gradleHome: options.configuration.sdkDirectory,
    events,
    expiresAt: String((yield* Clock.currentTimeMillis) + 300000),
  };
  const control =
    EffectArray.join(
      EffectArray.map(EffectRecord.toEntries(values), ([name, value]) => name + '=' + Base64Url.encode(value)),
      '\n',
    ) + '\n';
  if (new TextEncoder().encode(control).length > 16384) return yield* fail();
  yield* fs.writeFileString(controlFile, control, {mode: 0o600, flag: 'wx'});
  const controlDigest = sha256HexSync(control);
  yield* options.workspace.retainInput(controlFile, controlDigest);
  const previous = new Map<string, string>();
  const verify = Effect.gen(function* () {
    yield* options.verify;
    yield* verifyJavaGradleInstallation(options.configuration);
    if (
      ownedProcess.failure() ||
      (yield* fs.readFileString(controlFile)) !== control ||
      (yield* fs.readFileString(propertiesFile)) !== properties
    )
      return yield* fail();
    const current = yield* fs.stat(events);
    if (
      (yield* fs.realPath(events)) !== events ||
      current.type !== 'Directory' ||
      current.mode & 0o077 ||
      current.dev !== eventIdentity.dev ||
      Option.isNone(current.ino) ||
      Option.isNone(eventIdentity.ino) ||
      current.ino.value !== eventIdentity.ino.value
    )
      return yield* fail();
  });
  const verifyOperations = Effect.fn('semantic.verifyJavaGradleOperations')(
    function* (complete: boolean) {
      yield* verify;
      const names = (yield* fs.readDirectory(events)).sort();
      if (names.length > 256) return yield* LspFault.make({code: 'capacity'});
      const current = new Map<string, string>();
      for (const name of names) {
        if (!/^[a-f0-9-]{36}\.(?:connected|success|failure)$/u.test(name)) return yield* fail();
        const file = path.join(events, name);
        if ((yield* fs.realPath(file)) !== file || (yield* fs.stat(file)).type !== 'File') return yield* fail();
        current.set(name, new TextDecoder('utf-8', {fatal: true}).decode(yield* readBounded(file, 1024)));
      }
      for (const [name, value] of previous) if (current.get(name) !== value) return yield* fail();
      yield* Effect.try({
        try: () => verifyJavaGradleOperationFrames(current, {attempt, launch: nonce, ...identity}, complete),
        catch: () => LspFault.make({code: 'protocol'}),
      });
      for (const [name, value] of current) previous.set(name, value);
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(EffectDigest.Digest, digest),
  );
  yield* verifyOperations(false);
  return Object.freeze({
    verify: verifyOperations(false),
    complete: verifyOperations(true),
    jvmProperties: [
      '-Dthreadnote.ownedImport.controlUri=' + (yield* path.toFileUrl(controlFile)).href,
      '-Dthreadnote.ownedImport.controlSha256=' + controlDigest,
    ],
    finish: ownedProcess.finish,
  });
});

export interface JavaPreparationDrainContext {
  readonly runtimeDirectory: string;
  readonly gradleUserHome: string;
  readonly retainInput: JavaWorkspace['retainInput'];
  readonly verifyDisposed: JavaWorkspace['verifyDisposed'];
}
type JavaLaunchOptions = {
  readonly workspace: JavaWorkspace;
  readonly project: string;
  readonly worktree: string;
};
type JavaPreparationOptions = JavaLaunchOptions & {
  readonly capturePreparationProvider: (pid: number, finish: Effect.Effect<WireStop>) => void;
  readonly gradle?: typeof JavaPreparationGradle.Type;
  readonly beforeProviderLaunch?: () => void;
  readonly beforeGradleLaunch?: () => void;
  readonly captureGradleForeground?: (finish: Effect.Effect<WireStop>) => void;
  readonly verifyPreparation?: Effect.Effect<void, unknown>;
  readonly provisionOfflineCache?: (context: JavaPreparationDrainContext) => Effect.Effect<void, unknown>;
  readonly build: 'maven' | 'gradle';
  readonly inputs: JavaPreparationInputs;
  readonly drainBuildProcesses: (
    context: JavaPreparationDrainContext,
  ) => Effect.Effect<{readonly drained: boolean}, LspFault>;
};
export interface JavaPreparationRuntime {
  readonly pid: number;
  readonly finish: Effect.Effect<WireStop, LspFault>;
  readonly directory: string;
  readonly verify: Effect.Effect<void, unknown>;
  readonly inputs: JavaPreparationInputs;
  readonly projectJavaHome: string;
}
const preparationRuntimes = new WeakMap<JavaPreparationRuntime, LspWire>();
/** Host process identity, separate from setup permission and from a completed import. */
export const isJavaPreparationRuntime = (runtime: JavaPreparationRuntime) => preparationRuntimes.has(runtime);

/** The fixed importer alone owns the first reader and initialize channel; callers retain only bounded drain access. */
export const makeJavaPreparationClient = Effect.fn('semantic.makeJavaPreparationClient')(function* (
  runtime: JavaPreparationRuntime,
  admission: object,
  onNotification: (method: string, params: unknown) => void,
  settings: Schema.Json,
) {
  const wire = preparationRuntimes.get(runtime);
  if (!wire) return yield* fail();
  yield* consumeJavaPreparationConnection(runtime, admission);
  return yield* makeLspClient(wire, onNotification, settings);
});

/** Both owners must stop, including when either finalizer fails. An uncertain build keeps the entire workspace. */
export const finishJavaPreparation = Effect.fn('semantic.finishJavaPreparation')(function* (
  workspace: JavaWorkspace,
  finishProvider: Effect.Effect<WireStop, LspFault> | undefined,
  finishBuild: Effect.Effect<{readonly drained: boolean}, unknown>,
) {
  const provider = yield* Effect.exit(
    finishProvider
      ? finishProvider.pipe(
          Effect.flatMap(receipt =>
            receipt.drained && receipt.stdioClosed ? Effect.void : LspFault.make({code: 'exit'}),
          ),
        )
      : Effect.void,
  );
  // A new child has no pending caller interruption; the finalizer still awaits its bounded result.
  const buildFiber = yield* finishBuild.pipe(
    Effect.flatMap(receipt => (receipt.drained ? Effect.void : LspFault.make({code: 'exit'}))),
    Effect.timeoutOption(30000),
    Effect.flatMap(result => (Option.isSome(result) ? Effect.void : LspFault.make({code: 'timeout'}))),
    Effect.interruptible,
    Effect.forkChild,
  );
  const build = yield* Fiber.await(buildFiber);
  if (Exit.isFailure(provider) && Exit.isFailure(build))
    return yield* Effect.failCause(Cause.combine(provider.cause, build.cause));
  if (Exit.isFailure(provider)) return yield* Effect.failCause(provider.cause);
  if (Exit.isFailure(build)) return yield* Effect.failCause(build.cause);
  yield* workspace.confirmDrained({drained: true, stdioClosed: true});
});

/** The exact captured configuration image is pinned before any write; SDK before/after checks alone cannot bind a copy. */
export const materializeJavaRuntimeConfiguration = Effect.fn('semantic.materializeJavaRuntimeConfiguration')(function* (
  input: Uint8Array,
  directory: string,
  expectedDigest: string = javaRuntimeQualification.configurationDigest,
) {
  if (input.length > 16 * 1024) return yield* setupFault('provider', 'incompatible');
  const bytes = input.slice();
  if (sha256HexSync(bytes) !== expectedDigest) return yield* setupFault('provider', 'incompatible');
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (
    !path.isAbsolute(directory) ||
    path.resolve(directory) !== directory ||
    (yield* fs.realPath(directory)) !== directory
  )
    return yield* fail();
  const info = yield* fs.stat(directory);
  if (info.type !== 'Directory' || info.mode & 0o077) return yield* fail();
  const file = path.join(directory, 'config.ini');
  yield* fs.writeFile(file, bytes, {flag: 'wx', mode: 0o600});
  if ((yield* boundedFileDigest(file, 16 * 1024)) !== expectedDigest) return yield* fail();
  return file;
});

// Bind the verifier to the factory-owned object. Each use runs a fresh check.
const runtimeProjectSdkChecks = new WeakMap<
  object,
  {readonly home: string; readonly digest: string; readonly verify: Effect.Effect<void, unknown>}
>();

export function javaRuntimeProjectSdkCheck(runtime: object, home: string, digest: string) {
  const check = runtimeProjectSdkChecks.get(runtime);
  return check?.home === home && check.digest === digest ? check.verify : undefined;
}

/** Host-only SDK and process composition shared by preparation and analysis; callers cannot supply JVM arguments. */
export const makeJavaRuntime = Effect.fn('semantic.makeJavaRuntime')(
  function* (candidate: JavaRuntimeCandidate | undefined) {
    if (!candidate) return yield* setupFault('provider', 'missing');
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const digest = yield* EffectDigest.Digest;
    const selected = Object.freeze(
      structuredClone(
        yield* Schema.decodeEffect(JavaRuntimeCandidate, {onExcessProperty: 'error'})(candidate).pipe(
          Effect.mapError(() => setupFault('provider', 'incompatible')),
        ),
      ),
    );
    const staticPath = (value: string) =>
      value.length > 0 &&
      value.length <= 8192 &&
      wellFormed(value) &&
      !/\p{Cc}/u.test(value) &&
      path.isAbsolute(value) &&
      path.resolve(value) === value &&
      !EffectString.split(path.sep)(value).includes('.git');
    const directory = (value: string) =>
      Effect.gen(function* () {
        if (!staticPath(value) || (yield* fs.realPath(value)) !== value || (yield* fs.stat(value)).type !== 'Directory')
          return yield* fail();
      });
    const pins = javaRuntimePinsForHost();
    if (!pins) return yield* setupFault('provider', 'incompatible');
    const sdks = [
      [selected.serverDirectory, selected.serverTreeDigest, pins.serverTreeDigest, 'provider'],
      [selected.runtimeJavaHome, selected.runtimeSdkDigest, pins.runtimeSdkDigest, 'runtime'],
      [selected.projectJavaHome, selected.projectSdkDigest, pins.projectSdkDigest, 'project'],
    ] as const;
    const verifyLocal = Effect.gen(function* () {
      if (!isCurrentJavaRuntimePlatform(pins.platform)) return yield* setupFault('provider', 'incompatible');
      for (const [root, expected, qualified, component] of sdks)
        if (expected !== qualified || !staticPath(root)) return yield* setupFault(component, 'incompatible');
      for (const [root, , qualified, component] of sdks) {
        yield* Effect.gen(function* () {
          if (!(yield* fs.exists(root))) return yield* setupFault(component, 'missing');
          yield* directory(root).pipe(Effect.catchTag('LspFault', () => setupFault(component, 'incompatible')));
          if ((yield* semanticSdkDigest(root)) !== qualified) return yield* setupFault(component, 'incompatible');
        }).pipe(
          Effect.mapError(error =>
            Schema.is(SemanticSetupFault)(error) ? error : setupFault(component, 'unavailable'),
          ),
        );
      }
      for (const [root, expected, component] of [
        [selected.runtimeJavaHome, pins.runtimeExecutableDigest, 'runtime'],
        [selected.projectJavaHome, pins.projectExecutableDigest, 'project'],
      ] as const) {
        yield* Effect.gen(function* () {
          const file = javaExecutable(root);
          const info = yield* fs.stat(file);
          if (
            (yield* fs.realPath(file)) !== file ||
            info.type !== 'File' ||
            (runtimePlatform !== 'win32' && !(info.mode & 0o111)) ||
            (yield* boundedFileDigest(file, 64 * 1024 * 1024)) !== expected
          )
            return yield* setupFault(component, 'incompatible');
        }).pipe(
          Effect.mapError(error =>
            Schema.is(SemanticSetupFault)(error) ? error : setupFault(component, 'unavailable'),
          ),
        );
      }
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(EffectDigest.Digest, digest),
    );
    const hostVerifier = yield* SemanticJavaRuntimeVerifier;
    const verify = hostVerifier ? hostVerifier(selected) : verifyLocal;
    yield* verify;
    const launch = (
      mode: 'analysis' | 'preparation',
      input: JavaLaunchOptions,
      drainBuildProcesses?: JavaPreparationOptions['drainBuildProcesses'],
      build?: JavaPreparationOptions['build'],
      inputs?: JavaPreparationInputs,
      capturePreparationProvider?: JavaPreparationOptions['capturePreparationProvider'],
      preparation?: JavaPreparationOptions,
    ) => {
      const options = {...input};
      return Effect.gen(function* () {
        if (
          mode === 'preparation' &&
          (typeof drainBuildProcesses !== 'function' ||
            typeof capturePreparationProvider !== 'function' ||
            !['maven', 'gradle'].includes(build ?? '') ||
            !inputs ||
            inputs.build !== build ||
            inputs.worktree !== options.worktree ||
            inputs.copiedProject !== options.project)
        )
          return yield* fail();
        if (
          mode === 'preparation' &&
          build === 'gradle' &&
          (!preparation?.gradle ||
            typeof preparation.beforeGradleLaunch !== 'function' ||
            typeof preparation.captureGradleForeground !== 'function' ||
            typeof preparation.beforeProviderLaunch !== 'function' ||
            typeof preparation.provisionOfflineCache !== 'function' ||
            !Effect.isEffect(preparation.verifyPreparation))
        )
          return yield* fail();
        if (mode === 'preparation') yield* verifyJavaPreparationInputs(inputs!, {...options, build: build!});
        yield* verify;
        const privateDirectory = options.workspace.directory;
        yield* options.workspace.verify;
        for (const value of [privateDirectory, options.project, options.worktree]) yield* directory(value);
        if (
          !inside(privateDirectory, options.project, path.sep) ||
          inside(options.worktree, privateDirectory, path.sep) ||
          inside(privateDirectory, options.worktree, path.sep) ||
          EffectArray.some(sdks, ([root]) =>
            EffectArray.some(
              [options.worktree, privateDirectory],
              directory => inside(root, directory, path.sep) || inside(directory, root, path.sep),
            ),
          )
        )
          return yield* fail();
        const boundary = mode === 'preparation' ? yield* makeJavaMavenBoundary(options.workspace) : undefined;
        const windowsStorage = options.workspace.windowsStorage;
        const root = windowsStorage
          ? path.join(privateDirectory, 'jdt')
          : yield* fs.makeTempDirectory({directory: privateDirectory, prefix: 'jdt-'});
        if (windowsStorage) yield* windowsStorage.create(root);
        yield* directory(root);
        const launched: {started: boolean; held: boolean; wire: LspWire | undefined} = {
          started: false,
          held: false,
          wire: undefined,
        };
        let gradleOwner: Effect.Success<ReturnType<typeof makeJavaGradleForeground>> | undefined;
        const drainContext = Object.freeze({
          runtimeDirectory: root,
          gradleUserHome: path.join(root, 'gradle'),
          retainInput: options.workspace.retainInput,
          verifyDisposed: options.workspace.verifyDisposed,
        });
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            if (!launched.held) return;
            const provider = launched.wire?.finish ?? (launched.started ? LspFault.make({code: 'exit'}) : undefined);
            if (drainBuildProcesses)
              return yield* finishJavaPreparation(
                options.workspace,
                provider,
                Effect.gen(function* () {
                  const operations = yield* Effect.exit(gradleOwner?.complete ?? Effect.void);
                  const stopped = yield* Effect.exit(Effect.suspend(() => drainBuildProcesses(drainContext)));
                  if (Exit.isFailure(operations) && Exit.isFailure(stopped))
                    return yield* Effect.failCause(Cause.combine(operations.cause, stopped.cause));
                  if (Exit.isFailure(operations)) return yield* Effect.failCause(operations.cause);
                  if (Exit.isFailure(stopped)) return yield* Effect.failCause(stopped.cause);
                  return stopped.value;
                }),
              );
            if (provider) yield* options.workspace.confirmDrained(yield* provider);
          }).pipe(Effect.orDie),
        );
        for (const name of ['home', 'm2', 'configuration', 'data', 'tmp', 'gradle']) {
          const child = path.join(root, name);
          if (windowsStorage) yield* windowsStorage.create(child);
          else yield* fs.makeDirectory(child, {mode: 0o700});
        }
        if (mode === 'preparation' && build === 'gradle') {
          yield* Effect.uninterruptible(
            options.workspace.hold.pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  launched.held = true;
                }),
              ),
            ),
          );
          yield* preparation!.provisionOfflineCache!(drainContext);
          gradleOwner = yield* makeJavaGradleForeground({
            configuration: preparation!.gradle!,
            workspace: options.workspace,
            project: options.project,
            runtimeDirectory: root,
            javaHome: selected.projectJavaHome,
            verify: verify.pipe(
              Effect.andThen(options.workspace.verify),
              Effect.andThen(preparation!.verifyPreparation!),
            ),
            beforeLaunch: preparation!.beforeGradleLaunch!,
            capture: preparation!.captureGradleForeground!,
          });
        }
        const mavenConfiguration =
          mode === 'preparation' && build === 'maven'
            ? yield* materializeJavaMavenConfiguration(root, selected.projectJavaHome)
            : undefined;
        let verifyLaunch = verify.pipe(
          Effect.andThen(boundary?.verify ?? Effect.void),
          Effect.andThen(mavenConfiguration?.verify ?? Effect.void),
          Effect.andThen(preparation?.verifyPreparation ?? Effect.void),
        );
        const preparationProperties =
          mode === 'preparation'
            ? [
                '-Dthreadnote.java.preparedProjectUri=' + (yield* path.toFileUrl(options.project)).href,
                '-Dthreadnote.java.projectJavaHomeUri=' + (yield* path.toFileUrl(selected.projectJavaHome)).href,
                '-Dthreadnote.java.preparedMavenCacheUri=' + (yield* path.toFileUrl(path.join(root, 'm2'))).href,
                '-Dthreadnote.java.preparedGradleCacheUri=' + (yield* path.toFileUrl(drainContext.gradleUserHome)).href,
                '-Dthreadnote.java.preparedBuild=' + build,
                ...(gradleOwner
                  ? [
                      '-Dthreadnote.java.preparedGradleHomeUri=' +
                        (yield* path.toFileUrl(preparation!.gradle!.sdkDirectory)).href,
                    ]
                  : []),
              ]
            : [];
        const configuration = path.join(root, 'configuration');
        const configurationBytes = yield* readBounded(
          path.join(selected.serverDirectory, pins.configurationDirectory, 'config.ini'),
          16 * 1024,
        );
        if (windowsStorage) {
          if (sha256HexSync(configurationBytes) !== pins.configurationDigest) return yield* fail();
          const read = yield* windowsStorage.publish(configuration, [
            {name: 'config.ini', bytes: configurationBytes, maximumBytes: 16 * 1024},
          ]);
          verifyLaunch = verifyLaunch.pipe(
            Effect.andThen(read('config.ini')),
            Effect.flatMap(bytes => (sha256HexSync(bytes) === pins.configurationDigest ? Effect.void : fail())),
          );
          yield* verifyLaunch;
        } else {
          const file = yield* materializeJavaRuntimeConfiguration(
            configurationBytes,
            configuration,
            pins.configurationDigest,
          );
          yield* verifyLaunch;
          if ((yield* boundedFileDigest(file, 16 * 1024)) !== pins.configurationDigest) return yield* fail();
        }
        if (inputs) yield* verifyJavaPreparationInputs(inputs, {...options, build: build!});
        if (!launched.held)
          yield* Effect.uninterruptible(
            options.workspace.hold.pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  launched.held = true;
                }),
              ),
            ),
          );
        yield* verifyLaunch;
        const wire = yield* spawnLspWire({
          command: javaExecutable(selected.runtimeJavaHome),
          cwd: options.project,
          beforeCreation: () => {
            launched.started = true;
            if (build === 'gradle') preparation!.beforeProviderLaunch!();
          },
          captureOriginal: mode === 'preparation' ? capturePreparationProvider : undefined,
          args: [
            '-Djava.awt.headless=true',
            ...(gradleOwner?.jvmProperties ?? []),
            `-Dthreadnote.java.preparation=${mode === 'preparation' ? 'true' : 'false'}`,
            ...preparationProperties,
            '-Duser.home=' + path.join(root, 'home'),
            '-Dmaven.repo.local=' + path.join(root, 'm2'),
            '-Declipse.application=org.eclipse.jdt.ls.core.id1',
            '-Dosgi.bundles.defaultStartLevel=4',
            '-Declipse.product=org.eclipse.jdt.ls.core.product',
            '-Dosgi.install.area=' + (yield* path.toFileUrl(selected.serverDirectory)).href,
            '-Xmx512m',
            '--add-modules=ALL-SYSTEM',
            '--add-opens',
            'java.base/java.util=ALL-UNNAMED',
            '--add-opens',
            'java.base/java.lang=ALL-UNNAMED',
            '-jar',
            path.join(selected.serverDirectory, 'plugins/org.eclipse.equinox.launcher_1.8.0.v20260804-1928.jar'),
            '-configuration',
            path.join(root, 'configuration'),
            '-data',
            path.join(root, 'data'),
          ],
          environment: {
            PATH: path.join(selected.runtimeJavaHome, 'bin') + (runtimePlatform === 'win32' ? '' : ':/usr/bin:/bin'),
            JAVA_HOME: selected.runtimeJavaHome,
            HOME: path.join(root, 'home'),
            TMPDIR: path.join(root, 'tmp'),
            ...(runtimePlatform === 'win32'
              ? {TEMP: path.join(root, 'tmp'), TMP: path.join(root, 'tmp'), USERPROFILE: path.join(root, 'home')}
              : {}),
            GRADLE_USER_HOME: path.join(root, 'gradle'),
            JAVA_TOOL_OPTIONS: '',
            _JAVA_OPTIONS: '',
            JDK_JAVA_OPTIONS: '',
            CLASSPATH: '',
          },
        });
        launched.wire = wire;
        // Capture the ORIGINAL cached native finish before post-spawn verification can yield or fail.
        yield* verifyLaunch.pipe(Effect.onError(() => wire.finish.pipe(Effect.asVoid)));
        return {wire, directory: root, verify: verifyLaunch.pipe(Effect.andThen(gradleOwner?.verify ?? Effect.void))};
      }).pipe(
        Effect.timeoutOption(45000),
        Effect.flatMap(result =>
          Option.isSome(result) ? Effect.succeed(result.value) : LspFault.make({code: 'timeout'}),
        ),
      );
    };
    const runtime = {
      verify,
      identity: sha256HexSync(JSON.stringify(EffectArray.map(sdks, ([root, digest]) => [root, digest]))),
      projectJavaHome: selected.projectJavaHome,
      analysis: (options: JavaLaunchOptions) => launch('analysis', options),
      preparation: (options: JavaPreparationOptions) => {
        const captured = {...options};
        return launch(
          'preparation',
          captured,
          captured.drainBuildProcesses,
          captured.build,
          captured.inputs,
          captured.capturePreparationProvider,
          captured,
        ).pipe(
          Effect.map(runtime => {
            const prepared: JavaPreparationRuntime = Object.freeze({
              pid: runtime.wire.pid,
              finish: runtime.wire.finish,
              directory: runtime.directory,
              verify: runtime.verify,
              inputs: captured.inputs,
              projectJavaHome: selected.projectJavaHome,
            });
            preparationRuntimes.set(prepared, Object.freeze({...runtime.wire}));
            return prepared;
          }),
        );
      },
    };
    if (selected.projectSdkDigest === pins.projectSdkDigest)
      runtimeProjectSdkChecks.set(runtime, {
        home: selected.projectJavaHome,
        digest: pins.projectSdkDigest,
        verify,
      });
    return runtime;
  },
  effect =>
    effect.pipe(
      Effect.timeoutOption(45000),
      Effect.flatMap(result =>
        Option.isSome(result) ? Effect.succeed(result.value) : LspFault.make({code: 'timeout'}),
      ),
    ),
);
