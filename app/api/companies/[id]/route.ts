import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase";
import { getRequestUser, unauthorized } from "@/lib/api-auth";

// Per-request auth (cookie or Bearer token): never prerender, and never
// cache fetches (a cached token lookup would keep revoked tokens alive).
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/**
 * Verify the company belongs to the current user.
 *   - someone else's private company → 404 (do not reveal it exists)
 *   - a global company owned by someone else → 403 (it is visible to
 *     everyone in the scraper, so its existence is not a secret)
 */
async function verifyOwnership(
  companyId: string,
  userId: string
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const { data: company } = await supabase
    .from("companies")
    .select("user_id, is_global")
    .eq("id", companyId)
    .maybeSingle();

  if (!company || (company.user_id !== userId && !company.is_global))
    return { ok: false, status: 404, error: "Company not found" };
  if (company.user_id !== userId)
    return { ok: false, status: 403, error: "Cannot modify a shared company" };
  return { ok: true };
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const auth = await getRequestUser(request);
    if (!auth) return unauthorized();
    const userId = auth.userId;

    const ownership = await verifyOwnership(params.id, userId);
    if (!ownership.ok) {
      return NextResponse.json(
        { error: ownership.error },
        { status: ownership.status }
      );
    }

    const { error } = await supabase
      .from("companies")
      .delete()
      .eq("id", params.id)
      .eq("user_id", userId);
    if (error) throw error;

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting company:", error);
    return NextResponse.json(
      { error: "Failed to delete company" },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const auth = await getRequestUser(request);
    if (!auth) return unauthorized();
    const userId = auth.userId;

    const ownership = await verifyOwnership(params.id, userId);
    if (!ownership.ok) {
      return NextResponse.json(
        { error: ownership.error },
        { status: ownership.status }
      );
    }

    const body = await request.json();
    const updates: any = {};
    if (body.name !== undefined) updates.name = body.name;
    if (body.careersUrl !== undefined) updates.careers_url = body.careersUrl;
    if (body.domains !== undefined) updates.domains = body.domains;
    if (body.companyType !== undefined) updates.company_type = body.companyType || null;

    if (Object.keys(updates).length === 0) {
      return NextResponse.json(
        { error: "Nothing to update" },
        { status: 400 }
      );
    }

    const { data: company, error } = await supabase
      .from("companies")
      .update(updates)
      .eq("id", params.id)
      .eq("user_id", userId)
      .select()
      .single();

    if (error) throw error;

    return NextResponse.json({
      id: company.id,
      name: company.name,
      careersUrl: company.careers_url,
      createdAt: company.created_at,
      isGlobal: false,
    });
  } catch (error) {
    console.error("Error updating company:", error);
    return NextResponse.json(
      { error: "Failed to update company" },
      { status: 500 }
    );
  }
}
