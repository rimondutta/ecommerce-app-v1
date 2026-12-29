import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { SafeTextSchema } from '@/lib/mcp/schemas';

export function registerCustomerSupportPrompts(server: McpServer): void {
  server.registerPrompt(
    'order-support',
    {
      title: 'ToyHourse Order Support',
      description: 'Assist a customer with checking order status, courier tracking, or cancelling an eligible order.',
      argsSchema: z.object({
        orderIdentifier: SafeTextSchema(80).optional().describe('Order ObjectId or Invoice Number'),
        issue: SafeTextSchema(250).describe('Customer question or issue'),
      }),
    },
    async ({ orderIdentifier, issue }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              'Help the customer resolve their order question safely using ToyHourse MCP tools.',
              orderIdentifier ? `Order reference: ${orderIdentifier}` : '',
              `Issue: ${issue}`,
              '',
              'Guidelines:',
              '- Use get_my_orders, get_order_status, get_order_details, or track_order as appropriate.',
              '- Read store://return-policy and store://shipping-policy before stating store rules.',
              '- Only call cancel_order after confirming ownership and obtaining explicit confirmation from the user.',
            ]
              .filter(Boolean)
              .join('\n'),
          },
        },
      ],
    })
  );

  server.registerPrompt(
    'customer-service',
    {
      title: 'ToyHourse Customer Service Desk',
      description: 'Answer general store inquiries about delivery rates, payment methods, returns, and support contacts.',
      argsSchema: z.object({
        question: SafeTextSchema(300).describe('Customer inquiry'),
      }),
    },
    async ({ question }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Answer the customer's question accurately using ToyHourse MCP resources (store://information, store://shipping-policy, store://return-policy, store://payment-methods, store://customer-support).`,
              `Question: ${question}`,
              'Do not fabricate delivery timelines, phone numbers, or refund terms not present in store resources.',
            ].join('\n'),
          },
        },
      ],
    })
  );
}

