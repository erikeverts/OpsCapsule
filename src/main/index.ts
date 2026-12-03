import { homedir } from "node:os";
import { readKnownHostsFile } from "./extensions/ssh-known-hosts.js";
import { SSH_EXTENSION, discoverMacSshKeys, inspectTargetSsh, activateTargetSsh } from "./extensions/ssh-agent.js";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  net,
  nativeTheme,
  protocol,
  safeStorage,
  shell,
  utilityProcess,
} from "electron";
import {
  sshHostLookupInput,
  choosePathInput,
  paneNoteInput,
  savePaneNoteInput,
  savePaneLayoutInput,
  extensionToggleInput,
  createWorkspaceInput,
  credentialAuthenticateInput,
  credentialForgetInput,
  credentialImportInput,
  credentialOverviewInput,
  changeWorkspaceCredentialInput,
  credentialStatusInput,
  openExternalInput,
  resetContainerRuntimeInput,
  savePreferencesInput,
  deleteWorkspaceInput,
  discoverPathAliasesInput,
  inspectDirectoryInput,
  inspectAgentConfigurationInput,
  saveWorkspaceInput,
  startWorkspaceInput,
  stopWorkspaceInput,
  terminalAttachmentInput,
  terminalResizeInput,
  terminalWriteInput,
  workspaceDocumentInput,
} from "../shared/contracts.js";
import { IPC } from "../shared/ipc.js";
import { installApplicationMenu } from "./application-menu.js";
import { PreferencesStore } from "./preferences.js";
import {
  preferencesSchema,
  resolveTheme,
} from "../shared/preferences.js";
import { prepareIsolation } from "./isolation/prepare.js";
import { discoverPathAliases } from "./isolation/path-aliases.js";
import { CredentialBrokerSession } from "./credentials/broker.js";
import { createBrokerToken } from "./credentials/helper.js";
import { createCredentialIssuer } from "./credentials/issuer.js";
import { createSecretEncryptor } from "./credentials/encryptor.js";
import { CredentialStore, scopeContext } from "./credentials/store.js";
import { CredentialDefinitions } from "./credentials/definitions.js";
import { readAgentLogin } from "./credentials/agent-logins.js";
import { ssoLogin } from "./credentials/aws-profile.js";
import {
  assertUsableSecret,
  credentialOverview,
  credentialStatuses,
  credentialStatus,
  sharedCredentialReferences,
  readSecretFromFile,
  requireReference,
  storageContextFor,
} from "./credentials/service.js";
import type { PreferencesState } from "../shared/contracts.js";
import type { CapsuleBroker } from "./terminal-manager.js";
import {
  cleanupStaleWorkspaceRuntimes,
  cleanupWorkspaceRuntime,
  createWorkspaceRuntime,
} from "./runtime-directory.js";
import { TerminalManager } from "./terminal-manager.js";
import { checkTargetReadiness } from "./target-readiness.js";
import { WorkspaceRegistry } from "./workspace-registry.js";
import {
  discoverLocalResources,
  discoverAwsProfiles,
  inspectAgentConfigurationFile,
  inspectDirectory,
} from "./local-resources.js";
import { verifyPackagedTerminalWorker } from "./packaged-smoke.js";
import {
  RENDERER_SCHEME,
  RENDERER_URL,
  resolveRendererAssetPath,
} from "./renderer-protocol.js";
import { initializeHostToolEnvironment } from "./host-tools.js";
import { resolveHostGitExecutable } from "./git-config.js";
import { GIT_IDENTITY_EXTENSION_ID, LEGACY_GIT_IDENTITY_DIGEST } from "./extensions/git-identity.js";
import { createBuiltInExtensionHost } from "./extensions/built-ins.js";
import { ExtensionAvailability } from "./extensions/availability.js";
import { TargetPaneStore } from "./extensions/target-pane-store.js";

app.setName("OpsCapsule");
protocol.registerSchemesAsPrivileged([
  {
    scheme: RENDERER_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      codeCache: true,
    },
  },
]);

const isPackagedSmokeTest = process.env.OPSCAPSULE_PACKAGED_SMOKE_TEST === "1";
const smokeUserData = process.env.OPSCAPSULE_SMOKE_USER_DATA;
if (isPackagedSmokeTest && smokeUserData) {
  app.setPath("userData", smokeUserData);
}

let mainWindow: BrowserWindow | null = null;
let workspaceRegistry: WorkspaceRegistry;
const extensionHost = createBuiltInExtensionHost();
const hasSingleInstanceLock =
  isPackagedSmokeTest || app.requestSingleInstanceLock();

const terminalManager = new TerminalManager({
  events: {
    data: (event) => mainWindow?.webContents.send(IPC.terminalData, event),
    exit: (event) => mainWindow?.webContents.send(IPC.terminalExit, event),
  },
  forkWorker: (workerPath, options) =>
    utilityProcess.fork(workerPath, [], options),
  workerPath: join(__dirname, "terminal-worker.cjs"),
  onSessionStopped: (runtime) => extensionHost.stopContainerRuntime(runtime),
});

function registerRendererProtocol(): void {
  const rendererRoot = join(__dirname, "renderer");
  protocol.handle(RENDERER_SCHEME, (request) => {
    const assetPath = resolveRendererAssetPath(request.url, rendererRoot);
    if (!assetPath) {
      return new Response(null, { status: 404 });
    }
    return net.fetch(pathToFileURL(assetPath).toString());
  });
}

function registerIpcHandlers(availability: ExtensionAvailability): void {
  const paneStore = new TargetPaneStore(workspaceRegistry.stateDirectory);
  ipcMain.handle(IPC.readPaneLayout, (_event, input: unknown) => {
    const {sessionId} = stopWorkspaceInput.parse(input);
    return paneStore.readLayout(terminalManager.paneScope(sessionId));
  });
  ipcMain.handle(IPC.savePaneLayout, (_event, input: unknown) => {
    const {sessionId, layout} = savePaneLayoutInput.parse(input);
    return paneStore.saveLayout(terminalManager.paneScope(sessionId), layout);
  });
  ipcMain.handle(IPC.readPaneNote, (_event, input: unknown) => {
    const {sessionId, viewKey} = paneNoteInput.parse(input);
    return paneStore.readNote(terminalManager.noteScope(sessionId, viewKey));
  });
  ipcMain.handle(IPC.savePaneNote, (_event, input: unknown) => {
    const {sessionId, viewKey, text} = savePaneNoteInput.parse(input);
    return paneStore.saveNote(terminalManager.noteScope(sessionId, viewKey), text);
  });
  app.on("before-quit", event => {
    if (paneStore.saving) {
      event.preventDefault();
      void paneStore.drain().then(() => app.quit());
    }
  });
  const extensionEnabled = (id: string) => availability.enabled(id);
  ipcMain.handle(IPC.setExtensionEnabled, async (_event, input: unknown) => {
    const { id, enabled } = extensionToggleInput.parse(input);
    if (!extensionHost.inventory([]).some(entry => entry.id === id)) {
      throw new Error("Unknown bundled extension");
    }
    await availability.setEnabled(id, enabled);
  });
  ipcMain.handle(IPC.listExtensions, async () => {
    const { workspaces } = await workspaceRegistry.catalog();
    const targets = await Promise.all(
      workspaces.flatMap((workspace) =>
        workspace.targets.map((target) =>
          workspaceRegistry.resolveTarget(workspace.id, target.id),
        ),
      ),
    );
    return Promise.all(extensionHost.inventory(targets).map(async entry => ({
      ...entry, enabled: await extensionEnabled(entry.id),
    })));
  });

  ipcMain.handle(IPC.listWorkspaces, () => workspaceRegistry.catalog());

  ipcMain.handle(IPC.getWorkspace, (_event, input: unknown) => {
    const { workspaceId } = workspaceDocumentInput.parse(input);
    return workspaceRegistry.document(workspaceId);
  });

  ipcMain.handle(IPC.createWorkspace, (_event, input: unknown) => {
    const { manifest } = createWorkspaceInput.parse(input);
    return workspaceRegistry.create(manifest);
  });

  ipcMain.handle(IPC.saveWorkspace, (_event, input: unknown) => {
    const { workspaceId, revision, manifest } = saveWorkspaceInput.parse(input);
    return workspaceRegistry.save(workspaceId, revision, manifest);
  });

  ipcMain.handle(IPC.deleteWorkspace, async (_event, input: unknown) => {
    const { workspaceId, revision } = deleteWorkspaceInput.parse(input);
    if (terminalManager.hasActiveWorkspace(workspaceId)) {
      throw new Error(
        "Stop every capsule in this workspace before deleting it",
      );
    }
    const document = await workspaceRegistry.document(workspaceId);
    for (const target of document.manifest.targets) {
      if (!target.containerRuntime) {
        continue;
      }
      const resolvedTarget = await workspaceRegistry.resolveTarget(
        workspaceId,
        target.id,
      );
      if (
        await extensionHost.hasPersistentData(
          app.getPath("userData"),
          resolvedTarget,
        )
      ) {
        throw new Error(
          `Reset the Docker environment for target '${target.name}' before deleting this workspace. This keeps container data from being deleted as a side effect.`,
        );
      }
    }
    await paneStore.drain();
    await workspaceRegistry.deleteWorkspace(workspaceId, revision);
  });

  ipcMain.handle(IPC.choosePath, async (_event, input: unknown) => {
    const { kind } = choosePathInput.parse(input);
    const options: Electron.OpenDialogOptions = {
      properties: [kind === "directory" ? "openDirectory" : "openFile"],
      ...(process.platform === "darwin" ? { showHiddenFiles: true } : {}),
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  ipcMain.handle(IPC.inspectDirectory, (_event, input: unknown) => {
    const { path } = inspectDirectoryInput.parse(input);
    return inspectDirectory(path);
  });

  ipcMain.handle(IPC.discoverPathAliases, async (_event, input: unknown) => {
    const { path } = discoverPathAliasesInput.parse(input);
    try {
      return await discoverPathAliases(path);
    } catch {
      // A path that cannot be examined has no aliases to offer. Reporting
      // none is accurate and keeps a folder choice from failing outright.
      return [];
    }
  });

  ipcMain.handle(
    IPC.inspectAgentConfiguration,
    async (_event, input: unknown) => {
      const { path, workspaceId } = inspectAgentConfigurationInput.parse(input);
      let resolvedPath = path;
      if (!isAbsolute(path)) {
        if (!workspaceId) {
          throw new Error(
            "A workspace id is required for a managed relative path",
          );
        }
        resolvedPath = await workspaceRegistry.resolveAgentConfigurationPath(
          workspaceId,
          path,
        );
      }
      return inspectAgentConfigurationFile(resolvedPath);
    },
  );

  const sshEnabled = async () => process.platform === "darwin" && await extensionEnabled(SSH_EXTENSION);
  ipcMain.handle(IPC.sshHostLookup, async (_event, input: unknown) => {
    if (!await sshEnabled()) throw new Error("Enable SSH agent in Settings → Extensions.");
    const { host, chooseFile } = sshHostLookupInput.parse(input);
    let path = join(homedir(), ".ssh", "known_hosts");
    if (chooseFile) {
      const selected = await dialog.showOpenDialog({
        title: "Choose a trusted known_hosts file",
        defaultPath: join(homedir(), ".ssh"),
        properties: ["openFile", "showHiddenFiles"],
      });
      if (selected.canceled || !selected.filePaths[0]) return null;
      path = selected.filePaths[0];
    }
    try {
      return await readKnownHostsFile(path, host);
    } catch (error) {
      if (!chooseFile && (error as NodeJS.ErrnoException).code === "ENOENT") return { names: [], entries: [] };
      throw error;
    }
  });
  ipcMain.handle(IPC.discoverLocalResources, async () => ({
    ...await discoverLocalResources(),
    ...(await sshEnabled() ? await discoverMacSshKeys() : {}),
  }));

  const preferencesStore = new PreferencesStore(app.getPath("userData"));

  const preferencesState = async (): Promise<PreferencesState> => {
    const preferences = await preferencesStore.read();
    return {
      preferences,
      resolvedTheme: resolveTheme(
        preferences.theme,
        nativeTheme.shouldUseDarkColors,
      ),
    };
  };

  ipcMain.handle(IPC.getPreferences, async () => {
    // Applying the stored preference to nativeTheme keeps the native chrome,
    // such as the title bar and system dialogs, in step with the window.
    const { preferences } = await preferencesState();
    nativeTheme.themeSource = preferences.theme;
    return preferencesState();
  });

  ipcMain.handle(IPC.savePreferences, async (_event, input: unknown) => {
    const { preferences } = savePreferencesInput.parse(input);
    const saved = await preferencesStore.write(preferencesSchema.parse(preferences));
    nativeTheme.themeSource = saved.theme;
    return preferencesState();
  });

  // Following the system means reacting to it, not only reading it at launch.
  nativeTheme.on("updated", () => {
    void preferencesState().then((state) => {
      mainWindow?.webContents.send(IPC.themeChanged, state);
    });
  });

  ipcMain.handle(IPC.openExternal, async (_event, input: unknown) => {
    const { url } = openExternalInput.parse(input);
    // The renderer is not trusted to have validated this, and a manifest is
    // editable and shareable. Anything but http or https would turn a pinned
    // link into a way to run something on the machine.
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("That link is not a valid URL.");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Only http and https links can be opened.");
    }
    await shell.openExternal(parsed.toString());
  });

  const credentialStoreFor = () =>
    new CredentialStore(app.getPath("userData"), createSecretEncryptor(safeStorage));

  ipcMain.handle(IPC.checkTargetReadiness, async (_event, input: unknown) => {
    const { workspaceId, targetId } = startWorkspaceInput.parse(input);
    const resolvedTarget = await workspaceRegistry.resolveTarget(
      workspaceId,
      targetId,
    );
    const store = credentialStoreFor();
    const preferences = await preferencesStore.read();
    const gitIdentity = await extensionHost.gitIdentityFor(
      resolvedTarget, preferences.inheritHostGitConfig, extensionEnabled,
    );
    return checkTargetReadiness(
      resolvedTarget,
      undefined,
      (reference) =>
        store.has(
          reference,
          scopeContext(reference.scope, {
            workspaceId,
            targetId,
          }),
        ),
      {
        gitIdentity,
        sshCheck: (await inspectTargetSsh(resolvedTarget, sshEnabled))?.check,
        extensionHost,
        extensionEnabled,
      },
    );
  });

  ipcMain.handle(IPC.credentialStatus, async (_event, input: unknown) => {
    const { workspaceId } = credentialStatusInput.parse(input);
    const { manifest } = await workspaceRegistry.document(workspaceId);
    return credentialStatuses(credentialStoreFor(), manifest);
  });

  ipcMain.handle(IPC.credentialOverview, async (_event, input: unknown) => {
    const selected = credentialOverviewInput.parse(input);
    const { workspaces } = await workspaceRegistry.catalog();
    const manifests = await Promise.all(
      workspaces.map(async ({ id }) => (await workspaceRegistry.document(id)).manifest),
    );
    return credentialOverview(credentialStoreFor(), manifests, selected);
  });

  const definitions = new CredentialDefinitions(join(app.getPath("userData"), "credentials", "definitions"));
  ipcMain.handle(IPC.createCredentialDefinition, (_event, input: unknown) => definitions.create(input));
  ipcMain.handle(IPC.credentialSettings, async () => {
    const [saved, workspaces, profiles] = await Promise.all([
      definitions.list(), workspaceRegistry.manifestsWithRevision(), discoverAwsProfiles().catch(() => []),
    ]);
    const knownProfiles = new Set(profiles.map(profile => profile.name));
    const store = credentialStoreFor();
    const declarations = await Promise.all(workspaces.flatMap(({manifest, revision}) =>
      manifest.credentials.filter(reference => reference.scope === "user").map(async reference => ({
        workspaceId: manifest.metadata.id, workspaceName: manifest.metadata.name, revision, reference,
        status: (await credentialStatus(store, manifest, reference, knownProfiles)).detail,
        assignments: [
          ...(manifest.inferenceCredential === reference.id ? ["workspace inference"] : []),
          ...manifest.targets.filter(target => target.operationalCredential === reference.id || target.sshCredentials?.includes(reference.id)).map(target => target.name),
        ],
      }))
    ));
    return {definitions: saved, declarations};
  });
  ipcMain.handle(IPC.changeWorkspaceCredential, (_event, input: unknown) => {
    const {workspaceId, revision, referenceId, edit} = changeWorkspaceCredentialInput.parse(input);
    if (terminalManager.hasActiveWorkspace(workspaceId)) throw new Error("Stop this workspace’s capsules before changing its credentials.");
    return workspaceRegistry.changeUserCredential(workspaceId, revision, referenceId, edit);
  });
  ipcMain.handle(IPC.updateCredentialDefinition, (_event, expected: unknown, input: unknown) => definitions.update(expected, input));
  ipcMain.handle(IPC.deleteCredentialDefinition, (_event, expected: unknown) => definitions.delete(expected));
  ipcMain.handle(IPC.credentialShared, async () => {
    const { workspaces } = await workspaceRegistry.catalog();
    const manifests = await Promise.all(
      workspaces.map(async ({ id }) => (await workspaceRegistry.document(id)).manifest),
    );
    const reusable = new Map((await definitions.list()).map(reference => [reference.id, reference]));
    for (const reference of sharedCredentialReferences(manifests)) {
      if (!reusable.has(reference.id)) reusable.set(reference.id, reference);
    }
    return [...reusable.values()];
  });

  ipcMain.handle(IPC.credentialImport, async (_event, input: unknown) => {
    const request = credentialImportInput.parse(input);
    const { manifest } = await workspaceRegistry.document(request.workspaceId);
    const reference = requireReference(manifest, request.referenceId);

    // A provider login is taken from the agent's own store on the host, so the
    // user selects a login rather than hunting for a file, and only the
    // selected entry is imported instead of every provider they have used.
    if (reference.kind === "ssh-agent") throw new Error("Manage private SSH keys in the host agent");
    const secret = request.sourcePath
      ? await readSecretFromFile(request.sourcePath)
      : (request.secret ??
        (reference.kind === "provider-oauth" && reference.sourceProfile
          ? await readAgentLogin(
              reference.providerId ?? "",
              reference.sourceProfile,
            )
          : undefined));
    if (!secret) {
      throw new Error("No credential was supplied.");
    }
    assertUsableSecret(reference, secret);

    const store = credentialStoreFor();
    await store.write(
      reference,
      secret,
      scopeContext(
        reference.scope,
        storageContextFor(manifest, reference, request.targetId),
      ),
    );
    // Only status returns to the renderer; the secret never does.
    return credentialStatuses(store, manifest);
  });

  ipcMain.handle(IPC.credentialAuthenticate, async (_event, input: unknown) => {
    const request = credentialAuthenticateInput.parse(input);
    const { manifest } = await workspaceRegistry.document(request.workspaceId);
    const reference = requireReference(manifest, request.referenceId);
    if (reference.kind !== "aws-profile") {
      throw new Error(
        `'${reference.name}' is authenticated by importing a credential, not by signing in.`,
      );
    }
    if (!reference.sourceProfile) {
      throw new Error(`Select an AWS profile for '${reference.name}' first.`);
    }
    await ssoLogin(reference.sourceProfile);
    return credentialStatuses(credentialStoreFor(), manifest);
  });

  ipcMain.handle(IPC.credentialForget, async (_event, input: unknown) => {
    const request = credentialForgetInput.parse(input);
    const { manifest } = await workspaceRegistry.document(request.workspaceId);
    const reference = requireReference(manifest, request.referenceId);
    const store = credentialStoreFor();
    if (reference.kind === "ssh-agent") throw new Error("Manage private SSH keys in the host agent");
    await store.forget(
      reference,
      scopeContext(
        reference.scope,
        storageContextFor(manifest, reference, request.targetId),
      ),
    );
    return credentialStatuses(store, manifest);
  });

  ipcMain.handle(IPC.startWorkspace, async (_event, input: unknown) => {
    const { workspaceId, targetId } = startWorkspaceInput.parse(input);
    const resolvedTarget = await workspaceRegistry.resolveTarget(
      workspaceId,
      targetId,
    );
    await extensionHost.assertTargetEnabled(resolvedTarget, extensionEnabled);
    const sessionId = terminalManager.createSessionId();
    const credentialStore = new CredentialStore(
      app.getPath("userData"),
      createSecretEncryptor(safeStorage),
    );
    const credentialContext = {
      workspaceId: resolvedTarget.workspace.manifest.metadata.id,
      targetId: resolvedTarget.target.id,
    };
    const preferences = await preferencesStore.read();
    const gitIdentity = await extensionHost.gitIdentityFor(
      resolvedTarget, preferences.inheritHostGitConfig, extensionEnabled,
    );
    const runtime = await createWorkspaceRuntime(
      app.getPath("userData"),
      sessionId,
      resolvedTarget,
      (reference) =>
        credentialStore.read(
          reference,
          scopeContext(reference.scope, credentialContext),
        ),
      { gitIdentity, resolveHostGitExecutable, extensionHost },
    );
    let broker: CredentialBrokerSession | undefined;
    let ssh: Awaited<ReturnType<typeof activateTargetSsh>>;
    try {
      ssh = await activateTargetSsh(runtime, resolvedTarget, workspaceRegistry.stateDirectory, sshEnabled,
        async (target, keys) => {
          const choice = await dialog.showMessageBox({
            type: "question", buttons: ["Launch without SSH", "Allow assigned keys"],
            defaultId: 0, cancelId: 0, checkboxLabel: "Remember for this target",
            message: "Allow SSH signatures in " + target + "?",
            detail: "Processes in this capsule can sign with these host-agent keys until it stops.\n\n" + keys.join("\n"),
          });
          return { allow: choice.response === 1, remember: choice.checkboxChecked };
        });
      await extensionHost.startContainerRuntime(runtime, resolvedTarget);
      const isolation = await prepareIsolation(runtime, resolvedTarget);

      const references = [
        resolvedTarget.credentials.operational,
        resolvedTarget.credentials.inference,
      ].filter((reference) => reference !== undefined);

      let token: string | undefined;
      if (runtime.brokerSocket && references.length > 0) {
        token = createBrokerToken();
        broker = new CredentialBrokerSession({
          socketPath: runtime.brokerSocket,
          token,
          references,
          issue: createCredentialIssuer(credentialStore, credentialContext),
        });
        await broker.listen();
      }

      const brokerHandle: CapsuleBroker | undefined = ssh || broker ? {
        token,
        async close() { await Promise.all([ssh?.close(), broker?.close()]); },
      } : undefined;
      return await terminalManager.startWorkspace(
        sessionId,
        resolvedTarget,
        runtime,
        isolation,
        brokerHandle,
        await extensionHost.paneViews(extensionEnabled),
      );
    } catch (error) {
      await Promise.all([ssh?.close(), broker?.close()]);
      await extensionHost.stopContainerRuntime(runtime);
      await cleanupWorkspaceRuntime(runtime);
      throw error;
    }
  });

  ipcMain.handle(IPC.terminalWrite, (_event, input: unknown) => {
    const { sessionId, terminalId, data } = terminalWriteInput.parse(input);
    terminalManager.write(sessionId, terminalId, data);
  });

  ipcMain.handle(IPC.terminalAttach, (_event, input: unknown) => {
    const { sessionId, terminalId } = terminalAttachmentInput.parse(input);
    terminalManager.attach(sessionId, terminalId);
  });

  ipcMain.handle(IPC.terminalResize, (_event, input: unknown) => {
    const { sessionId, terminalId, cols, rows } =
      terminalResizeInput.parse(input);
    terminalManager.resize(sessionId, terminalId, cols, rows);
  });

  ipcMain.handle(IPC.stopWorkspace, async (_event, input: unknown) => {
    const { sessionId } = stopWorkspaceInput.parse(input);
    await terminalManager.stopSession(sessionId);
  });

  ipcMain.handle(IPC.resetContainerRuntime, async (_event, input: unknown) => {
    const { workspaceId, targetId } = resetContainerRuntimeInput.parse(input);
    if (terminalManager.hasActiveTarget(workspaceId, targetId)) {
      throw new Error("Stop this capsule before resetting its Docker environment");
    }
    const resolvedTarget = await workspaceRegistry.resolveTarget(
      workspaceId,
      targetId,
    );
    if (!resolvedTarget.target.containerRuntime) {
      throw new Error("This target does not declare a container runtime");
    }
    await extensionHost.resetContainerRuntime(
      app.getPath("userData"),
      resolvedTarget,
    );
  });
}

/** Matches --bg-1 in each theme, so the window does not flash the wrong colour. */
const windowBackground = { dark: "#0d161c", light: "#e7eef4" } as const;

async function createWindow(show = true): Promise<void> {
  const applicationIcon = join(
    app.getAppPath(),
    "assets",
    "icons",
    "png",
    "256x256.png",
  );
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 1000,
    minHeight: 650,
    show,
    backgroundColor:
      windowBackground[
        resolveTheme(
          (await new PreferencesStore(app.getPath("userData")).read()).theme,
          nativeTheme.shouldUseDarkColors,
        )
      ],
    icon: applicationIcon,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  mainWindow.on("closed", () => {
    void terminalManager.stopAll();
    mainWindow = null;
  });

  const developmentUrl = process.env.OPSCAPSULE_DEV_SERVER_URL;
  if (developmentUrl) {
    await mainWindow.loadURL(developmentUrl);
  } else {
    await mainWindow.loadURL(RENDERER_URL);
  }
}

if (!hasSingleInstanceLock) {
  app.quit();
}

void app
  .whenReady()
  .then(async () => {
    if (!hasSingleInstanceLock) {
      return;
    }
    await initializeHostToolEnvironment(
      isPackagedSmokeTest
        ? { loadLoginShellPath: async () => undefined }
        : {},
    );
    await cleanupStaleWorkspaceRuntimes(app.getPath("userData"));
    registerRendererProtocol();
    if (process.platform === "darwin") {
      app.dock?.setIcon(
        join(app.getAppPath(), "assets", "icons", "png", "256x256.png"),
      );
    }
    workspaceRegistry = new WorkspaceRegistry(app.getPath("userData"));
    const availability = new ExtensionAvailability(
      join(app.getPath("userData"), "extensions", "availability"),
      id => extensionHost.grantFor(id),
    );
    await availability.initializeGrant(
      GIT_IDENTITY_EXTENSION_ID,
      existsSync(workspaceRegistry.configDirectory) ? LEGACY_GIT_IDENTITY_DIGEST : undefined,
    ).catch(error => console.warn("Could not initialize the Git identity grant", error));
    await workspaceRegistry.initialize();
    registerIpcHandlers(availability);
    installApplicationMenu(() => mainWindow);
    await createWindow(!isPackagedSmokeTest);

    if (isPackagedSmokeTest) {
      await verifyPackagedTerminalWorker(
        join(__dirname, "terminal-worker.cjs"),
        app.getPath("temp"),
      );
      console.log("OpsCapsule packaged application verification passed.");
      mainWindow?.destroy();
      app.quit();
      return;
    }

    app.on("activate", async () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        await createWindow();
      }
    });

    app.on("second-instance", () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) {
          mainWindow.restore();
        }
        mainWindow.focus();
      }
    });
  })
  .catch((error: unknown) => {
    console.error("OpsCapsule failed to start:", error);
    app.exit(1);
  });

app.on("before-quit", () => void terminalManager.stopAll());
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
