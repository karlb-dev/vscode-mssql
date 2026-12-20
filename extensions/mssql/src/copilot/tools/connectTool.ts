/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from "vscode";
import { ToolBase } from "./toolBase";
import ConnectionManager from "../../controllers/connectionManager";
import * as Constants from "../../constants/constants";
import { MssqlChatAgent as loc } from "../../constants/locConstants";
import { getErrorMessage } from "../../utils/utils";
import { randomUUID } from "crypto";
import { IConnectionProfile } from "../../models/interfaces";

/** Parameters for the connect tool. */
export interface ConnectToolParams {
    profileId?: string;
    serverName?: string;
    database?: string;
}

/** Result of the connect tool. */
export interface ConnectToolResult {
    success: boolean;
    connectionId: string;
    message?: string;
    /** Id of the saved connection profile that was used, so the caller can report it. */
    profileId?: string;
    /** Saved profiles the caller can pick from when the request matched more than one login. */
    candidateProfiles?: ConnectToolCandidateProfile[];
}

/** A saved profile offered to the caller when a server-only request is ambiguous. */
export interface ConnectToolCandidateProfile {
    profileId: string;
    profileName?: string;
    database?: string;
    user?: string;
    authenticationType?: string;
}

/** Types of connection profile matches found during the workflow. */
export enum ConnectionMatchType {
    ProfileId = "profileId",
    ProfileNotFound = "profileNotFound",
    ExactMatch = "exactMatch",
    ServerMatch = "serverMatch",
    AmbiguousServerMatch = "ambiguousServerMatch",
    NoServerMatch = "noServerMatch",
    InvalidInput = "invalidInput",
}

/** Compares server or database names the way SQL Server does: ignoring case. */
function namesMatch(left: string | undefined, right: string | undefined): boolean {
    return (left ?? "").toLowerCase() === (right ?? "").toLowerCase();
}

/** Identifies how a saved profile signs in, so profiles that share a login count as one. */
function getCredentialKey(profile: IConnectionProfile): string {
    return JSON.stringify([
        profile.authenticationType ?? "",
        profile.user ?? "",
        profile.accountId ?? "",
        profile.tenantId ?? "",
    ]);
}

export class ConnectTool extends ToolBase<ConnectToolParams> {
    public readonly toolName = Constants.copilotConnectToolName;

    constructor(private _connectionManager: ConnectionManager) {
        super();
    }

    /**
     * Finds a connection profile based on the workflow:
     * 1. If profileId is provided, use that saved connection profile directly
     * 2. If serverName/database combo is provided:
     *    a) Look for exact match in saved connections and use it
     *    b) If no exact match, look for saved connections with the same server but a different
     *       database. If they all sign in the same way, use the first one. If they sign in with
     *       different credentials, report the match as ambiguous so the caller picks a profile
     *       instead of silently connecting with someone else's login.
     *    c) If no saved connection with same server exists, return null
     * Server and database names are compared case-insensitively, as SQL Server does.
     */
    private async findConnectionWithProperties(
        profileId?: string,
        serverName?: string,
        database?: string,
    ) {
        const profiles = await this._connectionManager.connectionStore.readAllConnections();

        // 1. If profileId is provided, use that saved connection profile directly
        if (profileId) {
            const profile = profiles.find((p) => p.id === profileId);
            if (profile) {
                return { profile, matchType: ConnectionMatchType.ProfileId };
            }
            return { profile: undefined, matchType: ConnectionMatchType.ProfileNotFound };
        }

        // 2. If serverName is provided, look for saved connections
        if (serverName) {
            // 2a. Look for exact match (same server and database)
            if (database) {
                const exactMatch = profiles.find(
                    (p) => namesMatch(p.server, serverName) && namesMatch(p.database, database),
                );
                if (exactMatch) {
                    return { profile: exactMatch, matchType: ConnectionMatchType.ExactMatch };
                }
            }

            // 2b. Look for saved connection with same server but different (or no specified) database
            const serverMatches = profiles.filter((p) => namesMatch(p.server, serverName));
            if (serverMatches.length > 0) {
                const credentialKeys = new Set(serverMatches.map(getCredentialKey));
                if (credentialKeys.size > 1) {
                    return {
                        profile: undefined,
                        matchType: ConnectionMatchType.AmbiguousServerMatch,
                        candidates: serverMatches,
                    };
                }
                return { profile: serverMatches[0], matchType: ConnectionMatchType.ServerMatch };
            }

            // 2c. No saved connection with same server exists
            return { profile: undefined, matchType: ConnectionMatchType.NoServerMatch };
        }

        return { profile: undefined, matchType: ConnectionMatchType.InvalidInput };
    }

    async call(
        options: vscode.LanguageModelToolInvocationOptions<ConnectToolParams>,
        _token: vscode.CancellationToken,
    ) {
        const { profileId, serverName, database } = options.input;

        // Find the appropriate connection profile using our workflow
        const result = await this.findConnectionWithProperties(profileId, serverName, database);
        if (!result.profile) {
            let errorMessage: string;
            switch (result.matchType) {
                case ConnectionMatchType.ProfileNotFound:
                    errorMessage = loc.connectToolProfileNotFoundError(profileId!);
                    break;
                case ConnectionMatchType.NoServerMatch:
                    errorMessage = loc.connectToolServerNotFoundError(serverName!);
                    break;
                case ConnectionMatchType.AmbiguousServerMatch:
                    return JSON.stringify({
                        message: loc.connectToolAmbiguousServerError(serverName!),
                        success: false,
                        candidateProfiles: result.candidates?.map((p) => ({
                            profileId: p.id,
                            profileName: p.profileName,
                            database: p.database,
                            user: p.user,
                            authenticationType: p.authenticationType,
                        })),
                    } as ConnectToolResult);
                case ConnectionMatchType.InvalidInput:
                    errorMessage = loc.connectToolInvalidInputError();
                    break;
                default:
                    errorMessage = loc.connectToolFailMessage;
            }
            return JSON.stringify({
                message: errorMessage,
                success: false,
            } as ConnectToolResult);
        }

        // Determine the database to use
        const targetDatabase = database || result.profile.database;
        let connectionId = randomUUID();

        let success: boolean;
        let message: string;
        try {
            let connInfo = result.profile;
            const handlePwdResult =
                await this._connectionManager.handlePasswordBasedCredentials(connInfo);
            if (handlePwdResult) {
                success = await this._connectionManager.connect(
                    connectionId,
                    {
                        ...connInfo,
                        database: targetDatabase,
                    },
                    {
                        connectionSource: "copilot_connectTool",
                    },
                );
            } else {
                success = false;
            }
            message = success ? loc.connectToolSuccessMessage : loc.connectToolFailMessage;
        } catch (err) {
            success = false;
            message = getErrorMessage(err);
        }
        return JSON.stringify({
            success,
            connectionId,
            message,
            profileId: result.profile.id,
        } as ConnectToolResult);
    }

    async prepareInvocation(
        options: vscode.LanguageModelToolInvocationPrepareOptions<ConnectToolParams>,
        _token: vscode.CancellationToken,
    ) {
        const { profileId, serverName, database } = options.input;

        let confirmationText: string;
        let invocationMessage: string;

        if (profileId) {
            confirmationText = loc.connectToolConfirmationMessageWithProfile(profileId);
            invocationMessage = loc.connectToolInvocationMessageWithProfile(profileId);
        } else {
            confirmationText = database
                ? loc.connectToolConfirmationMessageWithServerAndDatabase(serverName!, database)
                : loc.connectToolConfirmationMessageWithServerOnly(serverName!);
            invocationMessage = database
                ? loc.connectToolInvocationMessageWithServerAndDatabase(serverName!, database)
                : loc.connectToolInvocationMessageWithServerOnly(serverName!);
        }

        const confirmationMessages = {
            title: `${Constants.extensionName}: ${loc.connectToolConfirmationTitle}`,
            message: new vscode.MarkdownString(confirmationText),
        };

        return { invocationMessage, confirmationMessages };
    }
}
