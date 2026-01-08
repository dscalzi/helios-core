import { Distribution, Server, Module, Type, Required as HeliosRequired, JavaVersionProps, JavaPlatformOptions, Platform, JdkDistribution } from 'helios-distribution-types'
import { MavenComponents, MavenUtil } from '../util/MavenUtil'
import { join } from 'path'
import { LoggerUtil } from '../../util/LoggerUtil'
import { mcVersionAtLeast } from '../util/MojangUtils'

const logger = LoggerUtil.getLogger('DistributionFactory')

export class HeliosDistribution {

    private mainServerIndex!: number

    public readonly servers: HeliosServer[]

    constructor(
        public readonly rawDistribution: Distribution,
        commonDir: string,
        instanceDir: string
    ) {
        this.resolveMainServerIndex()
        this.servers = this.rawDistribution.servers.map(s => new HeliosServer(s, commonDir, instanceDir))
    }

    private resolveMainServerIndex(): void {
        for(let i=0; i<this.rawDistribution.servers.length; i++) {
            if(this.rawDistribution.servers[i].mainServer) {
                this.mainServerIndex = i
                return
            }
        }
        this.mainServerIndex = this.rawDistribution.servers.length > 0 ? 0 : -1
    }

    public getMainServer(): HeliosServer | null {
        return this.mainServerIndex > -1 ? this.servers[this.mainServerIndex] : null
    }

    public getServerById(id: string): HeliosServer | null {
        return this.servers.find(s => s.rawServer.id === id) ?? null
    }

}

export class HeliosServer {

    public readonly modules: HeliosModule[]
    public readonly hostname: string
    public readonly port: number
    public readonly effectiveJavaOptions: Required<JavaVersionProps>

    constructor(
        public readonly rawServer: Server,
        commonDir: string,
        instanceDir: string
    ) {
        this.modules = rawServer.modules.map(m => new HeliosModule(m, rawServer.id, commonDir, instanceDir))
        const { hostname, port } = this.parseAddress()
        this.hostname = hostname
        this.port = port
        this.effectiveJavaOptions = this.parseEffectiveJavaOptions()
    }

    private parseAddress(): { hostname: string, port: number } {
        const address = this.rawServer.address
        const pieces = address.split(':')
        if(pieces.length > 1) {
            return {
                hostname: pieces[0],
                port: Number(pieces[1])
            }
        } else {
            return {
                hostname: pieces[0],
                port: 25565
            }
        }
    }

    private parseEffectiveJavaOptions(): Required<JavaVersionProps> {

        // Quicker reference.
        const javaOptions = this.rawServer.javaOptions

        if(javaOptions == null) {
            return this.defaultUndefinedJavaOptions({})
        }

        // Calculate platform first.
        if(javaOptions.platformOptions != null) {

            // Current platform, current architecture.
            const currentArchOptions = javaOptions.platformOptions.find(({ platform, architecture }) => platform === process.platform && architecture === process.arch)
            if(currentArchOptions != null) {
                return this.defaultUndefinedJavaOptions(currentArchOptions)
            }

            // Current platform, any architecture.
            const anyArchOptions = javaOptions.platformOptions.find(({ platform, architecture }) => platform === process.platform && architecture == null)
            if(anyArchOptions != null) {
                return this.defaultUndefinedJavaOptions(anyArchOptions)
            }
        }

        // Java Options base properties.
        return this.defaultUndefinedJavaOptions(javaOptions)

    }

    private defaultUndefinedJavaOptions(props: JavaVersionProps): Required<JavaVersionProps> {
        return {
            supported: props.supported ?? this.defaultJavaVersion()[0],
            suggestedMajor: props.suggestedMajor ?? this.defaultJavaVersion()[1],
            distribution: props.distribution ?? this.defaultJavaPlatform()
        }
    }

    private defaultJavaVersion(): [string, number] {
        const mcVersion = this.rawServer.minecraftVersion
        if(mcVersionAtLeast('1.21', mcVersion)) {
            return ['>=21.x', 21]
        }
        if(mcVersionAtLeast('1.20.5', mcVersion)) {
            return ['>=21.x', 21]
        }
        if(mcVersionAtLeast('1.18', mcVersion)) {
            return ['>=17.x', 17]
        }
        if(mcVersionAtLeast('1.17', mcVersion)) {
            return ['>=16.x', 16]
        }
        return ['8.x', 8]
    }

    private defaultJavaPlatform(): JdkDistribution {
        return process.platform === 'darwin' ? JdkDistribution.CORRETTO : JdkDistribution.TEMURIN
    }
 
}

export class HeliosModule {

    public readonly subModules: HeliosModule[]

    private readonly mavenComponents: Readonly<MavenComponents>
    private readonly required: Readonly<Required<HeliosRequired>>
    private readonly localPath: string

    constructor(
        public readonly rawModule: Module,
        private readonly serverId: string,
        commonDir: string,
        instanceDir: string
    ) {

        this.mavenComponents = this.resolveMavenComponents()
        this.required = this.resolveRequired()
        this.localPath = this.resolveLocalPath(commonDir, instanceDir)

        if(this.rawModule.subModules != null) {
            this.subModules = this.rawModule.subModules.map(m => new HeliosModule(m, serverId, commonDir, instanceDir))
        } else {
            this.subModules = []
        }
        
    }

    private resolveMavenComponents(): MavenComponents {

        // Files need not have a maven identifier if they provide a path.
        if(this.rawModule.type === Type.File && this.rawModule.artifact.path != null) {
            return null! as MavenComponents
        }
        // Version Manifests never provide a maven identifier.
        if(this.rawModule.type === Type.VersionManifest) {
            return null! as MavenComponents
        }

        const isMavenId = MavenUtil.isMavenIdentifier(this.rawModule.id)

        if(!isMavenId) {
            if(this.rawModule.type !== Type.File) {
                throw new Error(`Module ${this.rawModule.name} (${this.rawModule.id}) of type ${this.rawModule.type} must have a valid maven identifier!`)
            } else {
                throw new Error(`Module ${this.rawModule.name} (${this.rawModule.id}) of type ${this.rawModule.type} must either declare an artifact path or have a valid maven identifier!`)
            }
        }

        try {
            return MavenUtil.getMavenComponents(this.rawModule.id)
        } catch(err) {
            throw new Error(`Failed to resolve maven components for module ${this.rawModule.name} (${this.rawModule.id}) of type ${this.rawModule.type}. Reason: ${(err as Error).message}`)
        }
        
    }

    private resolveRequired(): Required<HeliosRequired> {
        if(this.rawModule.required == null) {
            return {
                value: true,
                def: true
            }
        } else {
            return {
                value: this.rawModule.required.value ?? true,
                def: this.rawModule.required.def ?? true
            }
        }
    }

    private resolveLocalPath(commonDir: string, instanceDir: string): string {

        // Version Manifests have a pre-determined path.
        if(this.rawModule.type === Type.VersionManifest) {
            return join(commonDir, 'versions', this.rawModule.id, `${this.rawModule.id}.json`)
        }

        const relativePath = this.rawModule.artifact.path ?? MavenUtil.mavenComponentsAsNormalizedPath(
            this.mavenComponents.group,
            this.mavenComponents.artifact,
            this.mavenComponents.version,
            this.mavenComponents.classifier,
            this.mavenComponents.extension
        )

        switch (this.rawModule.type) {
            case Type.Library:
            case Type.Forge:
            case Type.ForgeHosted:
            case Type.Fabric:
            case Type.LiteLoader:
            case Type.NeoForge: // NeoForge libraries go to libraries folder
                return join(commonDir, 'libraries', relativePath)
            case Type.ForgeMod:
            case Type.LiteMod:
                // TODO Move to /mods/forge eventually..
                return join(commonDir, 'modstore', relativePath)
            case Type.FabricMod:
                return join(commonDir, 'mods', 'fabric', relativePath)
            case Type.NeoForgeMod: // NeoForge mods get their own folder
                return join(commonDir, 'mods', 'neoforge', relativePath)
            case Type.File:
            default:
                return join(instanceDir, this.serverId, relativePath) 
        }
        
    }

    public hasMavenComponents(): boolean {
        return this.mavenComponents != null
    }

    public getMavenComponents(): Readonly<MavenComponents> {
        return this.mavenComponents
    }

    public getRequired(): Readonly<Required<HeliosRequired>> {
        return this.required
    }

    public getPath(): string {
        return this.localPath
    }

    public getMavenIdentifier(): string {
        return MavenUtil.mavenComponentsToIdentifier(
            this.mavenComponents.group,
            this.mavenComponents.artifact,
            this.mavenComponents.version,
            this.mavenComponents.classifier,
            this.mavenComponents.extension
        )
    }

    public getExtensionlessMavenIdentifier(): string {
        return MavenUtil.mavenComponentsToExtensionlessIdentifier(
            this.mavenComponents.group,
            this.mavenComponents.artifact,
            this.mavenComponents.version,
            this.mavenComponents.classifier
        )
    }

    public getVersionlessMavenIdentifier(): string {
        return MavenUtil.mavenComponentsToVersionlessIdentifier(
            this.mavenComponents.group,
            this.mavenComponents.artifact,
            this.mavenComponents.classifier
        )
    }

    public hasSubModules(): boolean {
        return this.subModules.length > 0
    }

}
