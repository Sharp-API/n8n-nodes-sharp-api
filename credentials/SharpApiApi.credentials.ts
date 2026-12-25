import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class SharpApiApi implements ICredentialType {
	name = 'sharpApiOddsApi';

	displayName = 'SharpAPI Odds API';

	icon: Icon = {
		light: 'file:../icons/sharpapi.svg',
		dark: 'file:../icons/sharpapi.dark.svg',
	};

	documentationUrl = 'https://docs.sharpapi.io/en/authentication/';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description: 'Your SharpAPI key (sk_live_...) from sharpapi.io/dashboard/api-keys',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				'X-API-Key': '={{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: 'https://api.sharpapi.io/api/v1',
			url: '/account',
			method: 'GET',
		},
	};
}
