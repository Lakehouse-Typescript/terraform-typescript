package main

import (
	"context"
	"encoding/json"
	"log"

	"github.com/hashicorp/terraform-plugin-framework/datasource"
	datasourceschema "github.com/hashicorp/terraform-plugin-framework/datasource/schema"
	"github.com/hashicorp/terraform-plugin-framework/provider"
	providerschema "github.com/hashicorp/terraform-plugin-framework/provider/schema"
	"github.com/hashicorp/terraform-plugin-framework/providerserver"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type fixtureProvider struct{}

func (*fixtureProvider) Metadata(_ context.Context, _ provider.MetadataRequest, res *provider.MetadataResponse) {
	res.TypeName = "example"
	res.Version = "1.0.0"
}

func (*fixtureProvider) Schema(_ context.Context, _ provider.SchemaRequest, res *provider.SchemaResponse) {
	res.Schema = providerschema.Schema{Attributes: map[string]providerschema.Attribute{
		"region": providerschema.StringAttribute{Optional: true},
	}}
}

func (*fixtureProvider) Configure(context.Context, provider.ConfigureRequest, *provider.ConfigureResponse) {
}
func (*fixtureProvider) DataSources(context.Context) []func() datasource.DataSource {
	return []func() datasource.DataSource{func() datasource.DataSource { return &lookupDataSource{} }}
}
func (*fixtureProvider) Resources(context.Context) []func() resource.Resource {
	return []func() resource.Resource{
		func() resource.Resource { return &itemResource{} },
		func() resource.Resource { return &renamedResource{} },
		func() resource.Resource { return &privateResource{} },
	}
}

type itemResource struct{}

type itemModel struct {
	ID   types.String `tfsdk:"id"`
	Name types.String `tfsdk:"name"`
}

type lookupDataSource struct{}

func (*lookupDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, res *datasource.MetadataResponse) {
	res.TypeName = req.ProviderTypeName + "_lookup"
}

func (*lookupDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, res *datasource.SchemaResponse) {
	res.Schema = datasourceschema.Schema{Attributes: map[string]datasourceschema.Attribute{
		"id":   datasourceschema.StringAttribute{Computed: true},
		"name": datasourceschema.StringAttribute{Required: true},
	}}
}

func (*lookupDataSource) Read(ctx context.Context, req datasource.ReadRequest, res *datasource.ReadResponse) {
	var model itemModel
	res.Diagnostics.Append(req.Config.Get(ctx, &model)...)
	if res.Diagnostics.HasError() {
		return
	}
	model.ID = types.StringValue("id-" + model.Name.ValueString())
	res.Diagnostics.Append(res.State.Set(ctx, &model)...)
}

func (*itemResource) Metadata(_ context.Context, req resource.MetadataRequest, res *resource.MetadataResponse) {
	res.TypeName = req.ProviderTypeName + "_item"
}

func (*itemResource) Schema(_ context.Context, _ resource.SchemaRequest, res *resource.SchemaResponse) {
	res.Schema = schema.Schema{Attributes: map[string]schema.Attribute{
		"id":   schema.StringAttribute{Computed: true},
		"name": schema.StringAttribute{Required: true},
	}}
}

func (*itemResource) Create(ctx context.Context, req resource.CreateRequest, res *resource.CreateResponse) {
	var model itemModel
	res.Diagnostics.Append(req.Plan.Get(ctx, &model)...)
	if res.Diagnostics.HasError() {
		return
	}
	model.ID = types.StringValue("id-" + model.Name.ValueString())
	res.Diagnostics.Append(res.State.Set(ctx, &model)...)
}

func (*itemResource) Read(_ context.Context, req resource.ReadRequest, res *resource.ReadResponse) {
	res.State = req.State
}

func (*itemResource) Update(ctx context.Context, req resource.UpdateRequest, res *resource.UpdateResponse) {
	var model itemModel
	res.Diagnostics.Append(req.Plan.Get(ctx, &model)...)
	if res.Diagnostics.HasError() {
		return
	}
	model.ID = types.StringValue("id-" + model.Name.ValueString())
	res.Diagnostics.Append(res.State.Set(ctx, &model)...)
}

func (*itemResource) Delete(context.Context, resource.DeleteRequest, *resource.DeleteResponse) {}

type renamedResource struct{ itemResource }

type privateResource struct{ itemResource }

func (*privateResource) Metadata(_ context.Context, req resource.MetadataRequest, res *resource.MetadataResponse) {
	res.TypeName = req.ProviderTypeName + "_private"
}

func (*privateResource) ModifyPlan(ctx context.Context, req resource.ModifyPlanRequest, res *resource.ModifyPlanResponse) {
	if req.Plan.Raw.IsNull() {
		return
	}
	var model itemModel
	res.Diagnostics.Append(req.Plan.Get(ctx, &model)...)
	if res.Diagnostics.HasError() || model.Name.IsUnknown() || model.Name.IsNull() {
		return
	}
	token, err := json.Marshal("plan-" + model.Name.ValueString())
	if err != nil {
		res.Diagnostics.AddError("Invalid token", err.Error())
		return
	}
	res.Diagnostics.Append(res.Private.SetKey(ctx, "token", token)...)
}

func (r *privateResource) Create(ctx context.Context, req resource.CreateRequest, res *resource.CreateResponse) {
	r.itemResource.Create(ctx, req, res)
	var model itemModel
	res.Diagnostics.Append(res.State.Get(ctx, &model)...)
	if !res.Diagnostics.HasError() {
		token, _ := json.Marshal("state-" + model.Name.ValueString())
		res.Diagnostics.Append(res.Private.SetKey(ctx, "token", token)...)
	}
}

func (r *privateResource) Update(ctx context.Context, req resource.UpdateRequest, res *resource.UpdateResponse) {
	var model itemModel
	res.Diagnostics.Append(req.Plan.Get(ctx, &model)...)
	token, diagnostics := req.Private.GetKey(ctx, "token")
	res.Diagnostics.Append(diagnostics...)
	var value string
	if json.Unmarshal(token, &value) != nil || value != "plan-"+model.Name.ValueString() {
		res.Diagnostics.AddError("Missing plan token", "The saved plan token was not supplied.")
		return
	}
	r.itemResource.Update(ctx, req, res)
	token, _ = json.Marshal("state-" + model.Name.ValueString())
	res.Diagnostics.Append(res.Private.SetKey(ctx, "token", token)...)
}

func (*privateResource) Delete(ctx context.Context, req resource.DeleteRequest, res *resource.DeleteResponse) {
	var model itemModel
	res.Diagnostics.Append(req.State.Get(ctx, &model)...)
	token, diagnostics := req.Private.GetKey(ctx, "token")
	res.Diagnostics.Append(diagnostics...)
	var value string
	if json.Unmarshal(token, &value) != nil || value != "state-"+model.Name.ValueString() {
		res.Diagnostics.AddError("Missing state token", "The resource state token was not supplied.")
	}
}

func (*renamedResource) Metadata(_ context.Context, req resource.MetadataRequest, res *resource.MetadataResponse) {
	res.TypeName = req.ProviderTypeName + "_renamed"
}

func (*renamedResource) MoveState(context.Context) []resource.StateMover {
	sourceSchema := schema.Schema{Attributes: map[string]schema.Attribute{
		"id":   schema.StringAttribute{Computed: true},
		"name": schema.StringAttribute{Required: true},
	}}
	return []resource.StateMover{{SourceSchema: &sourceSchema, StateMover: func(_ context.Context, req resource.MoveStateRequest, res *resource.MoveStateResponse) {
		if req.SourceProviderAddress == "registry.terraform.io/acme/example" && req.SourceTypeName == "example_item" && req.SourceState != nil {
			res.TargetState = *req.SourceState
		}
	}}}
}

func main() {
	if err := providerserver.Serve(context.Background(), func() provider.Provider { return &fixtureProvider{} },
		providerserver.ServeOpts{Address: "registry.terraform.io/acme/example"}); err != nil {
		log.Fatal(err)
	}
}
