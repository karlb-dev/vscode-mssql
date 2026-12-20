/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from "vscode";
import * as sinon from "sinon";
import * as chai from "chai";
import sinonChai from "sinon-chai";
import { expect } from "chai";
import { ConnectTool, ConnectToolParams } from "../../src/copilot/tools/connectTool";
import ConnectionManager from "../../src/controllers/connectionManager";
import { ConnectionStore } from "../../src/models/connectionStore";
import { IConnectionProfile } from "../../src/models/interfaces";

chai.use(sinonChai);

suite("ConnectTool profile matching", () => {
    let sandbox: sinon.SinonSandbox;
    let connectionManager: sinon.SinonStubbedInstance<ConnectionManager>;
    let connectionStore: sinon.SinonStubbedInstance<ConnectionStore>;
    let connectTool: ConnectTool;
    let savedProfiles: IConnectionProfile[];

    const server = "myserver.example.com,1525";
    const profileA = {
        id: "profile-a",
        profileName: "Profile_A",
        server,
        database: "DatabaseA",
        authenticationType: "SqlLogin",
        user: "UserA",
    } as IConnectionProfile;
    const profileB = {
        id: "profile-b",
        profileName: "Profile_B",
        server,
        database: "DatabaseB",
        authenticationType: "SqlLogin",
        user: "UserB",
    } as IConnectionProfile;

    setup(() => {
        sandbox = sinon.createSandbox();
        connectionStore = sandbox.createStubInstance(ConnectionStore);
        connectionStore.readAllConnections.callsFake(async () => savedProfiles as never);
        connectionManager = sandbox.createStubInstance(ConnectionManager);
        sandbox.stub(connectionManager, "connectionStore").get(() => connectionStore);
        connectionManager.handlePasswordBasedCredentials.resolves(true);
        connectionManager.connect.resolves(true);
        connectTool = new ConnectTool(connectionManager as unknown as ConnectionManager);
        savedProfiles = [profileA, profileB];
    });

    teardown(() => {
        sandbox.restore();
    });

    async function callTool(input: ConnectToolParams) {
        const options = { input } as vscode.LanguageModelToolInvocationOptions<ConnectToolParams>;
        return JSON.parse(await connectTool.call(options, {} as vscode.CancellationToken));
    }

    function connectedProfile(): IConnectionProfile {
        expect(connectionManager.connect).to.have.been.calledOnce;
        return connectionManager.connect.firstCall.args[1] as IConnectionProfile;
    }

    test("does not pick the first login when saved profiles on the server use different logins", async () => {
        const result = await callTool({ serverName: server });

        expect(result.success).to.equal(false);
        expect(connectionManager.connect).to.not.have.been.called;
        expect(
            result.candidateProfiles.map((p: { profileId: string }) => p.profileId),
        ).to.deep.equal(["profile-a", "profile-b"]);
        expect(result.message).to.include(server);
    });

    test("does not pick the first login for a database that no saved profile names", async () => {
        const result = await callTool({ serverName: server, database: "OtherDb" });

        expect(result.success).to.equal(false);
        expect(connectionManager.connect).to.not.have.been.called;
    });

    test("matches server and database names regardless of case", async () => {
        const result = await callTool({
            serverName: server.toUpperCase(),
            database: "databaseb",
        });

        expect(result.success).to.equal(true);
        expect(result.profileId).to.equal("profile-b");
        expect(connectedProfile().user).to.equal("UserB");
    });

    test("uses the profile named by profileId", async () => {
        const result = await callTool({ profileId: "profile-b" });

        expect(result.success).to.equal(true);
        expect(result.profileId).to.equal("profile-b");
        expect(connectedProfile().user).to.equal("UserB");
    });

    test("still connects with the only saved profile on a server", async () => {
        savedProfiles = [profileA];

        const result = await callTool({ serverName: server, database: "OtherDb" });

        expect(result.success).to.equal(true);
        expect(result.profileId).to.equal("profile-a");
        expect(connectedProfile().database).to.equal("OtherDb");
    });

    test("still connects when every saved profile on the server uses the same login", async () => {
        savedProfiles = [profileA, { ...profileA, id: "profile-a2", database: "DatabaseA2" }];

        const result = await callTool({ serverName: server });

        expect(result.success).to.equal(true);
        expect(result.profileId).to.equal("profile-a");
        expect(connectedProfile().user).to.equal("UserA");
    });

    test("reports a missing server as before", async () => {
        const result = await callTool({ serverName: "otherserver" });

        expect(result.success).to.equal(false);
        expect(result.candidateProfiles).to.be.undefined;
        expect(connectionManager.connect).to.not.have.been.called;
    });
});
