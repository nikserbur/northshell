# Royal TSX documents (`.rtsz`)

Notes on the file format of Royal TSX / Royal TS documents, written for the importer in
`src/main/import/royalTsx.ts`. Royal does not publish the format, so every statement says where it comes from:

- **[mac]** — seen in a document saved by Royal TSX 6.0.2 on macOS.
- **[win]** — seen in a public document saved by Royal TS for Windows in 2022. Only its structure was looked at; nothing
  from it is in this repository.
- **[docs]** — from Royal's scripting reference, which describes the same objects under the same property names.
- **[other]** — from other open-source importers of the same files (mRemoteNG, facterm).
- **[unknown]** — not established. The importer does not rely on these.

All example values in this file are made up.

## Container

| Question | Answer | Source |
|---|---|---|
| What is a `.rtsz` file? | A UTF-8 XML text file: the byte order mark `EF BB BF`, then `<?xml version="1.0" encoding="utf-8"?>`. | mac, win |
| Is it compressed? | Neither sample is: no zip (`PK`) or gzip (`1F 8B`) signature. | mac, win |
| Can it be an archive? | A `.rtsz` may also be a zip archive holding the same XML as `Document.rtsz`. | other |
| Root element | `RTSZDocument`, no attributes, no namespace. | mac, win |
| DTD, entities | None: no `<!DOCTYPE`, no entity declarations, no CDATA, no comments, no attributes anywhere. | mac, win |
| Line endings | LF on macOS, CRLF on Windows; two-space indentation; macOS writes no newline after the root. | mac, win |
| Empty values | macOS leaves the element out. Windows writes it self-closing: `<Description />`. | mac, win |

## Structure

The document is a **flat list** of objects. Every child of `RTSZDocument` is one object; the element name is its
type. Objects are not nested in the XML: the tree is built from `ID` and `ParentID`. [mac, win]

```xml
<RTSZDocument>
  <RoyalDocument>
    <ID>11111111-0000-0000-0000-000000000001</ID>
    <Name>Example</Name>
    <DocumentType>Workspace</DocumentType>
  </RoyalDocument>
  <RoyalFolder>
    <ID>11111111-0000-0000-0000-000000000002</ID>
    <Name>Connections</Name>
    <PositionNr>4</PositionNr>
    <ParentID>11111111-0000-0000-0000-000000000001</ParentID>
  </RoyalFolder>
  <RoyalSSHConnection>
    <ID>11111111-0000-0000-0000-000000000003</ID>
    <Name>web-01</Name>
    <ParentID>11111111-0000-0000-0000-000000000002</ParentID>
    <URI>192.0.2.10</URI>
    <Port>2222</Port>
    <CredentialMode>3</CredentialMode>
    <CredentialId>11111111-0000-0000-0000-000000000005</CredentialId>
  </RoyalSSHConnection>
  <RoyalFolder>
    <ID>11111111-0000-0000-0000-000000000004</ID>
    <Name>Credentials</Name>
    <ParentID>11111111-0000-0000-0000-000000000001</ParentID>
  </RoyalFolder>
  <RoyalCredential>
    <ID>11111111-0000-0000-0000-000000000005</ID>
    <Name>deploy key</Name>
    <ParentID>11111111-0000-0000-0000-000000000004</ParentID>
    <UserName>deploy</UserName>
    <PrivateKeyMode>0</PrivateKeyMode>
    <PrivateKeyPath>~/.ssh/id_deploy</PrivateKeyPath>
  </RoyalCredential>
</RTSZDocument>
```

Facts that hold for every object in both samples:

- Each property is a child element with text content. Booleans are `True` / `False`, numbers are decimal text, ids
  are lower-case GUIDs, an unset id is `00000000-0000-0000-0000-000000000000`.
- **Properties are optional.** macOS leaves out what was never touched.
  Everything except the element name may be missing.
- `ParentID` names the containing object. Only `RoyalDocument` has none. Folders nest by pointing at another
  `RoyalFolder`; top-level folders point at the document.
- `PositionNr` orders siblings (2, 4, 6, …). Objects also appear in tree order in the file, which is not relied on.
- `Created`, `Modified` (`MM/dd/yyyy HH:mm:ss.fff`), `CreatedBy`, `ModifiedBy` are on every object. The last two hold
  the **account name of the person** who edited it.

## Object types

| Element | What it is | Source |
|---|---|---|
| `RoyalDocument` | The document itself; exactly one. `Name`, `DocumentType` (`Workspace`), `SaveOption`, `DeletedObjectHistory` (ids of removed objects, `;`-separated; they are not in the file), and, on Windows, `PasswordHash` and `LockdownPasswordHash`. May carry a login for its folders to inherit. | mac, win |
| `RoyalFolder` | A folder. `Name`, `ParentID`, `PositionNr`, `IsExpanded`. A new document has `Connections`, `Credentials` and `Tasks` at the top; they are ordinary folders. May carry a login (`CredentialMode` …). | mac, win |
| `RoyalTrash` | The trash can, one per document. What was deleted but is still kept has it as parent. | mac, win (the element), other (its children) |
| `RoyalCredential` | A shared credential, see below. | mac |
| `RoyalSSHConnection` | A terminal connection: SSH, Telnet or serial port, see below. | mac |
| `RoyalRDSConnection` | Remote Desktop. Host in `URI`, port in `RDPPort`. | win |
| `RoyalVNCConnection` | VNC. Host in `URI`, port in `Port` (5900). | docs |
| `RoyalWebConnection` | Web page; `URI` is a full URL. | docs |
| `RoyalFileTransferConnection`, `RoyalTeamViewerConnection`, `RoyalAppConnection`, `RoyalPerformanceConnection`, `RoyalPowerShellConnection`, `RoyalWindowsEventsConnection`, `RoyalWindowsProcessesConnection`, `RoyalWindowsServicesConnection`, `RoyalTerminalServicesConnection`, `RoyalHyperVConnection`, `RoyalVMwareConnection` | Other connection types. | docs |
| `RoyalDynamicFolder`, `RoyalDynamicCredential`, `RoyalInformation`, `RoyalToDo`, `RoyalManagementEndpoint`, `RoyalSecureGateway`, `RoyalRDSGateway`, `RoyalCommandTask`, `RoyalKeySequenceTask` | Organisation, gateways and tasks. | docs |

For the five documented types found in a file, the element name equals the type name of the scripting reference; the
other names are taken from the reference on that basis. An element the importer does not know is counted as skipped
under its own name, so a wrong or new name cannot break an import.

## Terminal connections (`RoyalSSHConnection`)

| Property | Meaning | Example | Source |
|---|---|---|---|
| `Name` | Display name. | `web-01` | mac |
| `URI` | Host name or address, without scheme or port. | `192.0.2.10` | mac |
| `Port` | TCP port; written even when it is 22. | `22`, `2222` | mac |
| `ConnectionType` | `ssh;SSH` for SSH, `telnet;Telnet` for Telnet. | `ssh;SSH` | mac, docs |
| `IsTelnetConnection` | `True` for Telnet. | `False` | mac, other |
| `IsSerialPortConnection` | `True` for a serial port (then `PortName`, `BaudRate` … apply). | `False` | mac, docs |
| `IsConnectionTemplate` | `True` for a template, which is not a real host. | `False` | mac |
| `PrivateKeyPath` | A key file set on the connection itself. | — | docs |
| `Description` | Free text. | — | docs |

"Is this SSH?" therefore means: the element is `RoyalSSHConnection`, `ConnectionType` is absent or starts with `ssh`,
and none of `IsTelnetConnection`, `IsSerialPortConnection`, `IsConnectionTemplate` is `True`.

### Where the login comes from

`CredentialMode` says how an object gets its user name and secret. The values are from the scripting reference
[docs]; modes 1, 2 and 3 were seen in files [mac, win].

| `CredentialMode` | Meaning | The user name is in |
|---|---|---|
| `0` (default, also when absent) | No credentials. | nothing |
| `1` | The credentials of the parent. | the parent folder, which has a mode of its own; in the end possibly the document |
| `2` | User name and password on the object itself. | `CredentialUsername` |
| `3` | An existing credential, by id. | the `RoyalCredential` whose `ID` equals `CredentialId` |
| `4` | A credential, by name. | the `RoyalCredential` whose `Name` equals `CredentialName` |
| `5` | From the context connection (templates only). | nothing |

`CredentialFromParent` is `True` exactly where the mode is `1` [win] and `False` elsewhere [mac, win]. The same
properties exist on `RoyalFolder` and `RoyalDocument`, which is how a login is inherited.

Properties that go with mode `2`:

| Property | Meaning | Source |
|---|---|---|
| `CredentialUsername` | User name; `DOMAIN\user` in Windows-oriented documents. | win |
| `CredentialPassword` | Password, encrypted (see below). | win |
| `CredentialKeyMode` | `0` = path to a key file, `1` = key embedded in the document. | mac, docs |
| `CredentialKeyFile` | Path of the private key file. | win (empty), docs |
| `CredentialKeyContent` | The embedded key. | win (empty), docs |
| `CredentialPassphrase` | Passphrase of the key, encrypted. | win (empty), docs |

## Shared credentials (`RoyalCredential`)

A credential is an object of its own, usually in the `Credentials` folder, and any number of connections can point
at it. [mac]

| Property | Meaning | Example | Source |
|---|---|---|---|
| `ID` | What `CredentialId` refers to. | GUID | mac |
| `Name` | Display name; what `CredentialName` refers to. | `deploy key` | mac |
| `UserName` | Login name. Capital `N`, unlike `CredentialUsername`. | `root` | mac |
| `PrivateKeyMode` | `0` = path to a key file, `1` = key embedded in the document. | `0` | mac, docs |
| `PrivateKeyPath` | Path of the private key file as typed; `~` is not expanded. | `~/.ssh/id_deploy` | mac |
| `PrivateKeyContent` | The embedded key (mode `1`). | — | docs |
| `Passphrase` | Passphrase of the key, encrypted. | — | docs |
| `Password` | Password, encrypted. Absent on macOS when there is none. | — | docs |

## Passwords and protected documents

What is known:

- A document never holds a password in clear text. Without a document password they are encrypted with a key built
  into the application; the rest of the XML stays readable. [docs] In the Windows sample every
  `CredentialPassword` is a 108-character base64 value. [win]
- That value is the same length on objects that inherit their login and plainly have no password of their own
  [win], so **a non-empty password element does not prove that a password was set** — it may be an encrypted empty
  string. macOS leaves the element out instead. [mac]
- `RoyalDocument` has `PasswordHash` and `LockdownPasswordHash`. Both are empty in a document without a password
  [win] and absent on macOS [mac]. Royal's staff confirm that `PasswordHash` is a hash of the document password,
  and a user describes it as 256 hex characters. [docs]
- With **Enable Encryption** the same sensitive fields are encrypted with a key derived from the document password
  (AES-256). There is a further option, **Encrypt complete file**. [docs]

What is not known — no protected document was available:

- [unknown] Whether host names, user names and key paths stay readable once a document password is set. Royal's
  description suggests they do.
- [unknown] What a file saved with "Encrypt complete file" looks like. Other importers assume it is neither XML nor
  zip.

## What the importer does

It never needs a password value, so it decrypts nothing.

| Input | Result |
|---|---|
| Larger than 16 MiB | refused: too large |
| Starts with a zip signature | the entry `Document.rtsz` (or the first `.rtsz`, or the first file) is unpacked in memory: at most 64 entries, 32 MiB unpacked, both as declared and as actually inflated; an encrypted entry is refused as protected |
| Not UTF-8 text, or not starting with `<`, or another root element | refused: not a readable Royal TSX document, with the hint that an encrypted document must be saved without protection first |
| XML with a `<!DOCTYPE` or any other `<!…>` declaration, undefined entities, or broken structure | refused: damaged. The reader knows no DTD and expands only `&lt; &gt; &amp; &quot; &apos;` and numeric references |
| More than 50 000 objects, 200 000 entity references or 5 000 SSH connections | refused: too large |
| `PasswordHash` or `LockdownPasswordHash` not empty | refused: protected. This is deliberately strict while the first unknown above stands |
| Anything else | read as below |

| Northshell session | From |
|---|---|
| name | `Name`, or the host when empty |
| host | `URI`; a scheme, `user@`, `:port` or a path around the host are tolerated, a password written into it is dropped, and an address that is still not a host name or an IP address is skipped |
| port | `Port`, else a port in `URI`, else 22 |
| user | the login found through `CredentialMode`, else `user@` in `URI`, else the default user from Settings |
| key file | the login's key path as written, else the connection's `PrivateKeyPath` |
| authentication | key file → key; no key but a password element → password, with nothing stored, so the first connect asks; otherwise agent |
| folder | the names of the Royal folders from the top down, joined with ` / ` |

Skipped, and listed in the preview with the reason: every other object type (counted per type), Telnet and serial
connections, templates, connections without a host, connections that fail validation, and everything in the trash.
A key embedded in the document is not taken over; the session is imported without it and marked.

## Sources

- Royal scripting reference: [object index](https://docs.royalapps.com/r2021/scripting/objects),
  [RoyalSSHConnection](https://docs.royalapps.com/r2023/scripting/objects/connections/royalsshconnection.html),
  [RoyalCredential](https://docs.royalapps.com/r2023/scripting/objects/organization/royalcredential.html),
  [RoyalFolder](https://docs.royalapps.com/r2023/scripting/objects/organization/royalfolder.html),
  [RoyalRDSConnection](https://docs.royalapps.com/r2023/scripting/objects/connections/royalrdsconnection.html)
- Royal on encryption: [security](https://docs.royalapps.com/r2023/royalts/getting-started/security.html),
  [document properties](https://docs.royalapps.com/r2023/royalts/reference/organization/document.html),
  [community thread](https://community.royalapps.com/t/what-encryption-is-used-in-the-rtsz-files-when-enabled/321)
- Other importers: [mRemoteNG pull request 3590](https://github.com/mRemoteNG/mRemoteNG/pull/3590),
  [facterm](https://github.com/Art-and-facts/facterm/blob/main/crates/facterm-core/src/import/royalts.rs)
