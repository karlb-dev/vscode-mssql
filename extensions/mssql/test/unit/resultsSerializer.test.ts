/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from "vscode";
import * as sinon from "sinon";
import * as chai from "chai";
import sinonChai from "sinon-chai";
import { expect } from "chai";
import * as os from "os";
import * as path from "path";
import { promises as fs } from "fs";
import ResultsSerializer from "../../src/models/resultsSerializer";
import SqlToolsServerClient from "../../src/languageservice/serviceclient";
import * as Constants from "../../src/constants/constants";

chai.use(sinonChai);

suite("ResultsSerializer save targets", () => {
    let sandbox: sinon.SinonSandbox;
    let client: sinon.SinonStubbedInstance<SqlToolsServerClient>;
    let writeFile: sinon.SinonStub;
    let serviceFilePaths: string[];

    const ownerUri = "vscode-remote://dev-container+abc/workspaces/app/query.sql";
    const remoteTarget = {
        scheme: "vscode-remote",
        authority: "dev-container+abc",
        path: "/workspaces/app/results.csv",
        fsPath: path.join(path.sep, "workspaces", "app", "results.csv"),
        toString: () => "vscode-remote://dev-container+abc/workspaces/app/results.csv",
    } as unknown as vscode.Uri;
    const localPath = path.join(os.tmpdir(), "local-results.csv");
    const localTarget = {
        scheme: "file",
        authority: "",
        path: localPath,
        fsPath: localPath,
        toString: () => `file://${localPath}`,
    } as unknown as vscode.Uri;

    setup(() => {
        sandbox = sinon.createSandbox();
        serviceFilePaths = [];
        client = sandbox.createStubInstance(SqlToolsServerClient);
        client.sendRequest.callsFake((async (_type: unknown, params: { filePath: string }) => {
            serviceFilePaths.push(params.filePath);
            await fs.writeFile(params.filePath, "id,name\n1,a\n");
            return { messages: undefined };
        }) as never);
        writeFile = sandbox.stub(vscode.workspace.fs, "writeFile").resolves();
        sandbox.stub(vscode.workspace, "getConfiguration").returns({
            get: (key: string, defaultValue?: unknown) =>
                key === Constants.configResultsOpenAfterSave ? false : defaultValue,
        } as unknown as vscode.WorkspaceConfiguration);
        sandbox.stub(vscode.window, "showInformationMessage").resolves(undefined);
        sandbox.stub(vscode.window, "showErrorMessage").resolves(undefined);
    });

    teardown(async () => {
        sandbox.restore();
        await fs.rm(localPath, { force: true });
    });

    function createSerializer(): ResultsSerializer {
        return new ResultsSerializer(client as unknown as SqlToolsServerClient);
    }

    test("passes a remote save target through instead of only its path", async () => {
        sandbox.stub(vscode.window, "showSaveDialog").resolves(remoteTarget);
        const serializer = createSerializer();
        const send = sandbox.stub(serializer, "sendRequestToService").resolves();

        await serializer.onSaveResults(ownerUri, 0, 0, "csv", []);

        expect(send).to.have.been.calledOnce;
        expect(send.firstCall.args[0]).to.equal("/workspaces/app/results.csv");
        expect(send.firstCall.args[5]).to.equal(remoteTarget);
    });

    test("passes a local save target as its file system path", async () => {
        sandbox.stub(vscode.window, "showSaveDialog").resolves(localTarget);
        const serializer = createSerializer();
        const send = sandbox.stub(serializer, "sendRequestToService").resolves();

        await serializer.onSaveResults(ownerUri, 0, 0, "csv", []);

        expect(send).to.have.been.calledOnce;
        expect(send.firstCall.args[0]).to.equal(localPath);
        expect(send.firstCall.args[5]).to.be.undefined;
    });

    test("has the service write a local temp file and copies it to a remote target", async () => {
        const serializer = createSerializer();

        await (serializer.sendRequestToService as (...args: unknown[]) => Thenable<void>).call(
            serializer,
            remoteTarget.path,
            0,
            0,
            "csv",
            undefined,
            remoteTarget,
        );

        expect(serviceFilePaths).to.have.lengthOf(1);
        const servicePath = serviceFilePaths[0];
        expect(path.dirname(servicePath)).to.equal(os.tmpdir());
        expect(path.extname(servicePath)).to.equal(".csv");
        expect(writeFile).to.have.been.calledOnce;
        expect(writeFile.firstCall.args[0]).to.equal(remoteTarget);
        expect(Buffer.from(writeFile.firstCall.args[1]).toString()).to.equal("id,name\n1,a\n");
        await expectMissing(servicePath);
    });

    test("removes the temp file when the service reports an error", async () => {
        client.sendRequest.callsFake((async (_type: unknown, params: { filePath: string }) => {
            serviceFilePaths.push(params.filePath);
            await fs.writeFile(params.filePath, "partial");
            return { messages: "disk full" };
        }) as never);
        const serializer = createSerializer();

        await (serializer.sendRequestToService as (...args: unknown[]) => Thenable<void>).call(
            serializer,
            remoteTarget.path,
            0,
            0,
            "csv",
            undefined,
            remoteTarget,
        );

        expect(writeFile).to.not.have.been.called;
        expect(vscode.window.showErrorMessage).to.have.been.calledOnce;
        await expectMissing(serviceFilePaths[0]);
    });

    test("still has the service write local targets directly", async () => {
        const serializer = createSerializer();

        await serializer.sendRequestToService(localPath, 0, 0, "csv", undefined);

        expect(serviceFilePaths).to.deep.equal([localPath]);
        expect(writeFile).to.not.have.been.called;
        expect((await fs.readFile(localPath)).toString()).to.equal("id,name\n1,a\n");
    });

    async function expectMissing(filePath: string): Promise<void> {
        const exists = await fs
            .access(filePath)
            .then(() => true)
            .catch(() => false);
        expect(exists, `${filePath} should have been removed`).to.equal(false);
    }
});
