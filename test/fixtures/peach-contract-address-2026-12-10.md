> For the complete documentation index, see [llms.txt](https://docs.peach.ag/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://docs.peach.ag/documentation/arc/aggregator/contract-address.md). Agents can also search and read this documentation through its [MCP server](https://docs.peach.ag/~gitbook/mcp).

# Contract Address

Arc Aggregator contracts and deployment details for Arc Mainnet and Arc Testnet.

### Arc Testnet Configuration

<table data-header-hidden><thead><tr><th width="212.32421875"></th><th></th></tr></thead><tbody><tr><td>Setting</td><td>Arc Testnet</td></tr><tr><td>Chain ID</td><td><code>5042002</code></td></tr><tr><td>API base URL</td><td><code>https://api-arc.cipheron.org</code></td></tr><tr><td>RPC URL</td><td><code>https://rpc.testnet.arc.io</code></td></tr><tr><td>Explorer</td><td><a href="https://explorer.testnet.arc.io">Arc Testnet Explorer</a></td></tr><tr><td>Execution Router</td><td><a href="https://explorer.testnet.arc.io/address/0x5FF56925140D6f5912C8Ca6593f2C3BC28190607"><code>0x5FF56925140D6f5912C8Ca6593f2C3BC28190607</code></a></td></tr><tr><td>Execution Permit2</td><td><a href="https://explorer.testnet.arc.io/address/0x000000000022D473030F116dDEE9F6B43aC78BA3"><code>0x000000000022D473030F116dDEE9F6B43aC78BA3</code></a></td></tr><tr><td>USDC ERC-20 interface</td><td><a href="https://explorer.testnet.arc.io/address/0x3600000000000000000000000000000000000000"><code>0x3600000000000000000000000000000000000000</code></a>, 6 decimals</td></tr></tbody></table>

Set `rpcUrl` to `https://rpc.testnet.arc.io` when using a version of `ARC_TESTNET_CONFIG` that still points to the previous Testnet RPC.

The current Arc API rejects `native_in=true` and `native_out=true`. Use token contract addresses, including the USDC ERC-20 interface. Use 6 decimals for the USDC ERC-20 interface and 18 decimals for native gas amounts. The SDK's native-token constants and encoding support do not enable native swaps on this deployment.

### Arc Mainnet Configuration

Arc Mainnet (chain ID 5042) has two Execution Routers. Select the router that matches the swap call.

#### Network

<table data-header-hidden><thead><tr><th width="226.55078125"></th><th></th></tr></thead><tbody><tr><td>Setting</td><td>Arc Mainnet</td></tr><tr><td>Chain ID</td><td><code>5042</code></td></tr><tr><td>API base URL</td><td><code>https://api.peach.ag/arc</code></td></tr><tr><td>RPC URL</td><td><code>https://rpc.mainnet.arc.io</code></td></tr><tr><td>Explorer</td><td><a href="https://explorer.arc.io">Arc Explorer</a></td></tr><tr><td>USDC ERC-20 interface</td><td><a href="https://explorer.arc.io/address/0x3600000000000000000000000000000000000000"><code>0x3600000000000000000000000000000000000000</code></a>, 6 decimals</td></tr></tbody></table>

#### Execution Routers

<table data-header-hidden><thead><tr><th width="93.46484375"></th><th width="441.97265625"></th><th></th></tr></thead><tbody><tr><td>Router</td><td>Swap calls</td><td>Mainnet address</td></tr><tr><td>V1</td><td>Legacy Direct via <code>GET /router/swap</code>. Legacy delegated via <code>GET /router/swap/prepare</code> and <code>POST /router/swap/build</code>.</td><td><a href="https://explorer.arc.io/address/0x2528F3190603B85A155D48C31946703d71f921ED"><code>0x2528F3190603B85A155D48C31946703d71f921ED</code></a></td></tr><tr><td>V2</td><td>Direct via <code>GET /router/swap/allowance</code> or <code>GET /router/allowance/swap</code>. Delegated via <code>GET /router/permit2/swap</code> with local build, or via <code>GET /router/swap/permit2</code> and <code>POST /router/swap/permit2/build</code>.</td><td><a href="https://explorer.arc.io/address/0xb3401Af65D38cc51cAeC2DaC2D75cbC33525023d"><code>0xb3401Af65D38cc51cAeC2DaC2D75cbC33525023d</code></a></td></tr></tbody></table>

#### V1 Protocol Contracts

| Contract                                  | Address                                                                                                                    | Purpose                                                                    |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| ArcExecutionRouter Proxy                  | [`0x2528F3190603B85A155D48C31946703d71f921ED`](https://explorer.arc.io/address/0x2528F3190603B85A155D48C31946703d71f921ED) | Transaction destination, Direct Allowance spender, and Router event source |
| Initial ArcExecutionRouter Implementation | [`0x7EE354a605bb693656EA2A08602f14122D39B024`](https://explorer.arc.io/address/0x7EE354a605bb693656EA2A08602f14122D39B024) | Initial implementation behind the proxy                                    |
| Initial ArcSettlementModule               | [`0xbF969bB9939Fbb0740F3620d65394b1ba19B21c4`](https://explorer.arc.io/address/0xbF969bB9939Fbb0740F3620d65394b1ba19B21c4) | Settlement logic for the initial Router implementation                     |

#### V2 Protocol Contracts

| Contract                                  | Address                                                                                                                    | Purpose                                                                    |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| ArcExecutionRouter Proxy                  | [`0xb3401Af65D38cc51cAeC2DaC2D75cbC33525023d`](https://explorer.arc.io/address/0xb3401Af65D38cc51cAeC2DaC2D75cbC33525023d) | Transaction destination, Direct Allowance spender, and Router event source |
| Initial ArcExecutionRouter Implementation | [`0x7837D127f00aD485A784A8000CfE18cb1Ed1a14d`](https://explorer.arc.io/address/0x7837D127f00aD485A784A8000CfE18cb1Ed1a14d) | Initial implementation behind the proxy                                    |
| Initial ArcSettlementModule               | [`0x478544526bf8319F4611590905e78f3D7C561C1b`](https://explorer.arc.io/address/0x478544526bf8319F4611590905e78f3D7C561C1b) | Settlement logic for the initial Router implementation                     |
| Initial ArcExecutionPlanVerifier          | [`0x8546eF495f077f458932D5Da5E114136DB1B5d69`](https://explorer.arc.io/address/0x8546eF495f077f458932D5Da5E114136DB1B5d69) | Validates execution plans for the initial Router implementation            |

#### Arc Mainnet Router V2 Adapters

These are the adapters returned by the production V2 transaction builder for the 21 active providers.

<table data-header-hidden><thead><tr><th width="227.71875"></th><th></th></tr></thead><tbody><tr><td>Provider</td><td>Arc Mainnet Adapter</td></tr><tr><td><code>ACHSWAPV2</code></td><td><a href="https://explorer.arc.io/address/0x8E11Daa35C8A70B2479958458cee4cE32b726AaC"><code>0x8E11Daa35C8A70B2479958458cee4cE32b726AaC</code></a></td></tr><tr><td><code>ACHSWAPV3</code></td><td><a href="https://explorer.arc.io/address/0x80DF2910E5B37812F50B90eCaead252B683C90aB"><code>0x80DF2910E5B37812F50B90eCaead252B683C90aB</code></a></td></tr><tr><td><code>AEROLITE</code></td><td><a href="https://explorer.arc.io/address/0xEc9f54759F6695D3e08e7B8a8DFD0e21cd169932"><code>0xEc9f54759F6695D3e08e7B8a8DFD0e21cd169932</code></a></td></tr><tr><td><code>AEROSLIPSTREAM</code></td><td><a href="https://explorer.arc.io/address/0x5628653353d50aA1eb12ae70871Fa09b56c36665"><code>0x5628653353d50aA1eb12ae70871Fa09b56c36665</code></a></td></tr><tr><td><code>ARCADEV3</code></td><td><a href="https://explorer.arc.io/address/0x8645fEcb2a2f72e5063241A36FDeA3f54d6F9CcE"><code>0x8645fEcb2a2f72e5063241A36FDeA3f54d6F9CcE</code></a></td></tr><tr><td><code>ARCHERYV3</code></td><td><a href="https://explorer.arc.io/address/0x0937b2a08e027cf356D55e887C452E73fbe8ebfe"><code>0x0937b2a08e027cf356D55e887C452E73fbe8ebfe</code></a></td></tr><tr><td><code>DROPSWAPV2</code></td><td><a href="https://explorer.arc.io/address/0xd7bE0B84FD1Afb51D81bcc501Fe2e1C941993114"><code>0xd7bE0B84FD1Afb51D81bcc501Fe2e1C941993114</code></a></td></tr><tr><td><code>JPEGWORLDV2</code></td><td><a href="https://explorer.arc.io/address/0x52530239635C80EC652AbD3dF0A34fC8e586d2a5"><code>0x52530239635C80EC652AbD3dF0A34fC8e586d2a5</code></a></td></tr><tr><td><code>LAUNCHPAD</code></td><td><a href="https://explorer.arc.io/address/0x3Ac3C6BD0e8613c722CE5205b3c5b1a68ecE5CAc"><code>0x3Ac3C6BD0e8613c722CE5205b3c5b1a68ecE5CAc</code></a></td></tr><tr><td><code>PANCAKE_INFINITY_CL</code></td><td><a href="https://explorer.arc.io/address/0x6424Af12ea503704B18Aba928aEc78ee23843d7C"><code>0x6424Af12ea503704B18Aba928aEc78ee23843d7C</code></a></td></tr><tr><td><code>PQF</code></td><td><a href="https://explorer.arc.io/address/0xA09C6A7Bbc3ed2bfa26c5Ad03693cB306D3D9b11"><code>0xA09C6A7Bbc3ed2bfa26c5Ad03693cB306D3D9b11</code></a></td></tr><tr><td><code>SUSHISWAPV2</code></td><td><a href="https://explorer.arc.io/address/0xF8E711b60e0097056a26CCF70aD894e6525cD0af"><code>0xF8E711b60e0097056a26CCF70aD894e6525cD0af</code></a></td></tr><tr><td><code>SUSHISWAPV3</code></td><td><a href="https://explorer.arc.io/address/0x9c6CBA7A274EC42a226AFFA31b7937Ab60313675"><code>0x9c6CBA7A274EC42a226AFFA31b7937Ab60313675</code></a></td></tr><tr><td><code>SYNTHRAV3</code></td><td><a href="https://explorer.arc.io/address/0xEAD52a52BE887FDd56ABBa278b6B9eA46da61eda"><code>0xEAD52a52BE887FDd56ABBa278b6B9eA46da61eda</code></a></td></tr><tr><td><code>TOPAZCL</code></td><td><a href="https://explorer.arc.io/address/0xD4483146db66Dc8A99Ea493300c2eEd4eFFf1257"><code>0xD4483146db66Dc8A99Ea493300c2eEd4eFFf1257</code></a></td></tr><tr><td><code>UNISWAPV2</code></td><td><a href="https://explorer.arc.io/address/0xe76A591e93c51ee155FF9402A5E9248f8bceaC3b"><code>0xe76A591e93c51ee155FF9402A5E9248f8bceaC3b</code></a></td></tr><tr><td><code>UNISWAPV3</code></td><td><a href="https://explorer.arc.io/address/0xf585A4e24Ea1763aeaDd749544D5E432f7FbF120"><code>0xf585A4e24Ea1763aeaDd749544D5E432f7FbF120</code></a></td></tr><tr><td><code>UNISWAPV4</code></td><td><a href="https://explorer.arc.io/address/0xD95E6B3C3b1B2bB136987F9705071205f64b2802"><code>0xD95E6B3C3b1B2bB136987F9705071205f64b2802</code></a></td></tr><tr><td><code>UNITFLOWV2</code></td><td><a href="https://explorer.arc.io/address/0x763Ec684a10cA6b29324a90754F835287C8f52dA"><code>0x763Ec684a10cA6b29324a90754F835287C8f52dA</code></a></td></tr><tr><td><code>UNITFLOWV3</code></td><td><a href="https://explorer.arc.io/address/0x83358E7B47e9740CF349498a917F98784bE60B84"><code>0x83358E7B47e9740CF349498a917F98784bE60B84</code></a></td></tr><tr><td><code>WARPV2</code></td><td><a href="https://explorer.arc.io/address/0xF32b1e9f132978B0d867aEc213FeCAD7F3aa594f"><code>0xF32b1e9f132978B0d867aEc213FeCAD7F3aa594f</code></a></td></tr></tbody></table>

The `AERODROMEV3` request alias resolves to `AEROLITE`. Check [Get Status](https://docs.peach.ag/api-reference/arc-aggregator/status) for active providers and request a fresh route for your pair and amount.

#### Integration Configuration

* Use chain ID `5042` for the wallet and RPC client. Set `executionRouterAddress` to V2 for `swapAllowance()` and `allowanceSwap()`. Set `legacyExecutionRouterAddress` to V1 for the SDK's legacy `swap()`.
* For a Direct swap, verify `tx.to` and use the selected Router proxy as the ERC-20 allowance spender.
* For a delegated swap, approve the input token to Execution Permit2 ([`0x000000000022D473030F116dDEE9F6B43aC78BA3`](https://explorer.arc.io/address/0x000000000022D473030F116dDEE9F6B43aC78BA3)). Use the selected Router proxy as the Permit2 Witness spender and final transaction destination. See [Delegated Swaps](https://docs.peach.ag/documentation/arc/aggregator/core-features/delegated-execution-with-permit2-witness).
* For the September 7, 2026 V1 deployment, execution signer version `1` was configured with signer `0x8a283840B4219a05cEBDfc09Fe33B58A7F52a562`. Signer authorization is enforced by the Router and can change through governance.
* Index Router events at each proxy. Start at block `19609969` for V1 and block `29318781` for V2.

See [Client Configuration](https://docs.peach.ag/documentation/arc/aggregator/core-features/api-configuration-cancellation-and-errors) for Mainnet and Testnet SDK setup.

See [Smart Contract Functions](https://docs.peach.ag/documentation/arc/aggregator/smart-contract-functions) for key calls, parameters and selectors.

See [Connect to Arc](https://docs.arc.io/arc/references/connect-to-arc) for official network configuration.


---

# Agent Instructions
This documentation is published with GitBook. GitBook is the documentation platform designed so that both humans and AI agents can read, navigate, and reason over technical content effectively. Learn more at gitbook.com.

## Querying This Documentation
If you need additional information that is not directly available in this page, you can query the documentation by asking a question.

Perform an HTTP GET request on the following URL with the `ask` and `goal` query parameters:

```
GET https://docs.peach.ag/documentation/arc/aggregator/contract-address.md?ask=<question>&goal=<user_goal>
```

`ask` is the immediate question: it should be specific, self-contained, and written in natural language.
`goal` is what the user is ultimately trying to achieve, the reason they need the answer. Sharing it helps GitBook give you a better, more relevant answer. A goal is most helpful when it describes the outcome the user wants rather than restating the question. For example, with `ask=how do I create an API token`, a goal like `automate deployments from our CI pipeline` lets GitBook tailor the answer to that use case.

The response will contain a direct answer to the question and relevant excerpts and sources from the documentation.

Use this mechanism when the answer is not explicitly present in the current page, you need clarification or additional context, or you want to retrieve related documentation sections.
